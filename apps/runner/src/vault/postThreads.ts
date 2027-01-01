import type { RunnerPost, RunnerPostSummary } from '@shared/all/domains/electron';
import { splitContent } from '@shared/all/helpers/postContent';
import { RUNNER_FILE_NOT_HERE } from '@shared/all/validators';
import { readablePostSql } from '@shared/vault-core/postAccess';

import type { VaultDb } from './db';
import { utc } from './posts';

// A store's posts as the feed reads them (.specs/posts.md "Posts on a
// runner"): a file's post and the thread under it, in the tables the server
// keeps a thread in (Post.parentPostId) and its votes in (Vote). Whoever may read a post may answer
// it (vault-core/postAccess.ts `mayAnswerPost`); every call here starts by
// finding the thread's top post and asking whether the caller reads it.

/** Who is asking, as the store let them in (service.ts `enter`). */
export type PostReader = {
  userId: number;
  /** Whose files they read. */
  readers: number[];
  /** A board member: of those files, only what the rule lets them. */
  viewer?: { userId: number; spaceIds: number[] };
};

/** The most reposts one list sends. */
const REPOSTS = 50;
export const REPOST_FILES_ONLY = 'Only a file can be reposted.';

/** A reply or a repost was changed or deleted by someone it is not for. A
 *  file's own post is never either: the file is deleted, by its owner. */
export const POST_NOT_YOURS = 'Only whoever wrote this can change it.';

/** SQL: the post is a reply or a repost, the two a person writes. */
const WRITTEN = `("parentPostId" IS NOT NULL OR "repostId" IS NOT NULL)`;

type DumpVote = { userId: number; type: string };
type DumpRow = {
  uuid: string;
  userId: number;
  content: string;
  createdAt: string;
  /** A repost of the file's post; else a reply under `parent`. */
  repost: boolean;
  parent: string | null;
  rows: string[];
  votes: DumpVote[];
};
/** What people wrote on one file's post (`dump`): the post's own id and
 *  votes, then its replies and reposts, parents first. */
export type ThreadDump = { file: string | null; votes: DumpVote[]; posts: DumpRow[] };

/** The most replies one thread sends. */
const THREAD_REPLIES = 500;

/** SQL: the post `post` is a file's post the caller reads because they read
 *  its owner's files (`$3`); for a board member, by the rule. */
const readableFile = (post: string, who: PostReader): string => `(
  ${post}."userId" = ANY($3::int[])
  AND EXISTS (SELECT 1 FROM "_postUploads" fpu WHERE fpu."A" = ${post}."id")
  ${who.viewer ? `AND ${readablePostSql(post, who.viewer.userId, who.viewer.spaceIds)}` : ''})`;

/** SQL: the post `r` is the top of a thread the caller reads: their own, or
 *  a file's post of someone whose files they read (for a board member, by
 *  the rule), or a repost of such a file's post. `$2` is the caller, `$3`
 *  whose files they read. A kept note is its owner's alone. */
const readableTop = (who: PostReader): string => `r."parentPostId" IS NULL AND r."status" <> 'DELETED' AND (
  r."userId" = $2
  OR ${readableFile('r', who)}
  OR EXISTS (SELECT 1 FROM "Post" o
              WHERE o."id" = r."repostId" AND o."status" <> 'DELETED' AND ${readableFile('o', who)}))`;

/** What a card counts on the post `p`. `$2` is the caller. */
const SUMMARY_COLUMNS = `p."uuid"::text AS "id", p."voteCount",
  (SELECT v."type"::text FROM "Vote" v WHERE v."postId" = p."id" AND v."userId" = $2) AS "voted",
  (SELECT count(*)::int FROM "Post" c
    WHERE c."parentPostId" = p."id" AND c."status" <> 'DELETED') AS "replies"`;

// A file's post holds the file's text, which its card never shows: only a
// reply and a repost send their words.
const POST_COLUMNS = `${SUMMARY_COLUMNS}, p."userId", ${utc('p."createdAt"')} AS "createdAt",
  (SELECT pp."uuid"::text FROM "Post" pp WHERE pp."id" = p."parentPostId") AS "parentId",
  (SELECT o."uuid"::text FROM "Post" o WHERE o."id" = p."repostId") AS "repostOf",
  CASE WHEN p."parentPostId" IS NULL AND p."repostId" IS NULL THEN ''
       ELSE COALESCE((SELECT string_agg(pc."text", '' ORDER BY pc."seq")
                        FROM "PostContent" pc WHERE pc."postId" = p."id"), p."content")
  END AS "content"`;

export class VaultPostThreads {
  constructor(private readonly db: VaultDb) {}

  /** The post of each file in a list, for its card. */
  async ofUploads(uploadIds: string[], caller: number): Promise<Map<string, RunnerPostSummary>> {
    if (uploadIds.length === 0) return new Map();
    const rows = await this.db.query<RunnerPostSummary & { uploadId: string }>(
      `SELECT pu."B" AS "uploadId", ${SUMMARY_COLUMNS}
         FROM "_postUploads" pu JOIN "Post" p ON p."id" = pu."A"
        WHERE pu."B" = ANY($1::text[]) AND p."parentPostId" IS NULL`,
      [uploadIds, caller]
    );
    return new Map(rows.map(({ uploadId, ...post }) => [uploadId, post]));
  }

  /** The row ids of the post `postId` and of the top of its thread, when
   *  the caller reads that thread. Throws when they do not, in the words of
   *  a post that is not here: a refusal never says a post exists.
   *  `readsFile`: the caller reads the file the thread is about. False for
   *  their own repost of a file that is no longer shared with them. */
  private async find(postId: string, who: PostReader): Promise<{ id: number; topId: number; readsFile: boolean }> {
    const [row] = await this.db.query<{ id: number; topId: number; readsFile: boolean }>(
      `WITH RECURSIVE up AS (
         SELECT p."id", p."parentPostId", p."id" AS "target" FROM "Post" p
          WHERE p."uuid" = $1::uuid AND p."status" <> 'DELETED'
         UNION ALL
         SELECT p."id", p."parentPostId", up."target" FROM "Post" p JOIN up ON p."id" = up."parentPostId"
       )
       SELECT up."target" AS "id", r."id" AS "topId",
              (r."repostId" IS NULL OR EXISTS (
                 SELECT 1 FROM "Post" o
                  WHERE o."id" = r."repostId" AND o."status" <> 'DELETED'
                    AND (o."userId" = $2 OR ${readableFile('o', who)}))) AS "readsFile"
         FROM up JOIN "Post" r ON r."id" = up."id"
        WHERE ${readableTop(who)}`,
      [postId, who.userId, who.readers]
    );
    if (!row) throw new Error(RUNNER_FILE_NOT_HERE);
    return row;
  }

  /** The thread `postId` is in: its top post and every reply under it,
   *  oldest first, and whether the caller reads its file (`find`). */
  async thread(
    postId: string,
    who: PostReader
  ): Promise<{ topId: number; readsFile: boolean; post: RunnerPost; replies: RunnerPost[] }> {
    const { topId, readsFile } = await this.find(postId, who);
    const [post, ...replies] = await this.db.query<RunnerPost>(
      `WITH RECURSIVE down AS (
         SELECT p."id", 0 AS "depth" FROM "Post" p WHERE p."id" = $1
         UNION ALL
         SELECT p."id", down."depth" + 1 FROM "Post" p JOIN down ON p."parentPostId" = down."id"
          WHERE p."status" <> 'DELETED'
       )
       SELECT ${POST_COLUMNS} FROM "Post" p JOIN down ON down."id" = p."id"
        ORDER BY (down."depth" > 0), p."createdAt", p."id" LIMIT ${THREAD_REPLIES + 1}`,
      [topId, who.userId]
    );
    return { topId, readsFile, post, replies };
  }

  /** Repost the file's post `postId` inside its store, as the caller, with
   *  their words: a top-level Post naming it (Post.repostId), as the server
   *  keeps a repost. Read by whoever reads the file. It has no content rows,
   *  so the ingest never embeds it, and it is no note (posts.ts). */
  async repost(postId: string, content: string, who: PostReader): Promise<void> {
    const { id, topId } = await this.find(postId, who);
    const rows = await this.db.query(
      `INSERT INTO "Post" ("userId", "content", "status", "repostId", "updatedAt")
       SELECT $1, $2, 'PRIVATE', o."id", CURRENT_TIMESTAMP FROM "Post" o
        WHERE o."id" = $3 AND o."repostId" IS NULL AND $3 = $4::int
       RETURNING "id"`,
      [who.userId, content, id, topId]
    );
    // A reply and a repost are not reposted, as on Factiii.
    if (rows.length === 0) throw new Error(REPOST_FILES_ONLY);
  }

  /** The store's newest reposts of files the caller reads, newest first,
   *  each with the row id of the post it reposts. */
  async reposts(who: PostReader): Promise<{ post: RunnerPost; ofId: number }[]> {
    const rows = await this.db.query<RunnerPost & { ofId: number }>(
      `SELECT ${POST_COLUMNS}, p."repostId" AS "ofId"
         FROM "Post" p JOIN "Post" o ON o."id" = p."repostId"
        WHERE p."parentPostId" IS NULL AND p."status" <> 'DELETED' AND o."status" <> 'DELETED'
          AND (o."userId" = $2 OR ${readableFile('o', who)})
        ORDER BY p."createdAt" DESC, p."id" DESC LIMIT $1::int`,
      [REPOSTS, who.userId, who.readers]
    );
    return rows.map(({ ofId, ...post }) => ({ post, ofId }));
  }

  /** The caller's vote on `postId`, as the server takes one (posts.vote):
   *  one a person a post, the same vote again takes it back, the other one
   *  changes it. The post's count is its upvotes less its downvotes. */
  async vote(
    postId: string,
    type: 'UPVOTE' | 'DOWNVOTE',
    who: PostReader
  ): Promise<RunnerPostSummary> {
    const { id } = await this.find(postId, who);
    const taken = await this.db.query(
      `DELETE FROM "Vote" WHERE "postId" = $1 AND "userId" = $2 AND "type" = $3::"VoteType" RETURNING "postId"`,
      [id, who.userId, type]
    );
    if (taken.length === 0) {
      await this.db.query(
        `INSERT INTO "Vote" ("postId", "userId", "type") VALUES ($1, $2, $3::"VoteType")
         ON CONFLICT ("postId", "userId")
         DO UPDATE SET "type" = EXCLUDED."type", "createdAt" = CURRENT_TIMESTAMP`,
        [id, who.userId, type]
      );
    }
    const [post] = await this.db.query<RunnerPostSummary>(
      `WITH counted AS (
         UPDATE "Post" SET "voteCount" = (
           SELECT count(*) FILTER (WHERE v."type" = 'UPVOTE') - count(*) FILTER (WHERE v."type" = 'DOWNVOTE')
             FROM "Vote" v WHERE v."postId" = $1)
          WHERE "id" = $1 RETURNING "voteCount"
       )
       SELECT p."uuid"::text AS "id", counted."voteCount",
              (SELECT v."type"::text FROM "Vote" v WHERE v."postId" = p."id" AND v."userId" = $2) AS "voted",
              (SELECT count(*)::int FROM "Post" c
                WHERE c."parentPostId" = p."id" AND c."status" <> 'DELETED') AS "replies"
         FROM "Post" p, counted WHERE p."id" = $1`,
      [id, who.userId]
    );
    return post;
  }

  /** Change the words of a reply or a repost: its writer's alone. */
  async edit(postId: string, content: string, who: PostReader): Promise<void> {
    const { id } = await this.find(postId, who);
    const rows = splitContent(content);
    const [post] = await this.db.query<{ reply: boolean }>(
      `UPDATE "Post" SET "content" = $3, "updatedAt" = CURRENT_TIMESTAMP
        WHERE "id" = $1 AND "userId" = $2 AND ${WRITTEN}
        RETURNING ("parentPostId" IS NOT NULL) AS "reply"`,
      [id, who.userId, rows[0] ?? '']
    );
    if (!post) throw new Error(POST_NOT_YOURS);
    // A repost keeps its words on the post alone, as when it was made.
    if (!post.reply) return;
    await this.db.batch([
      { sql: 'DELETE FROM "PostContent" WHERE "postId" = $1', params: [id] },
      {
        sql: `INSERT INTO "PostContent" ("postId", "seq", "text")
              SELECT $1, t."seq", t."text" FROM unnest($2::text[]) WITH ORDINALITY AS t("text", "seq")`,
        params: [id, rows]
      }
    ]);
  }

  /** Delete a reply or a repost, with everything under it: for whoever
   *  wrote it, and for the store's owner (`owner`), whose files these
   *  threads are on. */
  async remove(postId: string, who: PostReader, owner: boolean): Promise<void> {
    const { id } = await this.find(postId, who);
    const gone = await this.db.query(
      `DELETE FROM "Post" WHERE "id" = $1 AND ${WRITTEN} AND ("userId" = $2 OR $3::boolean) RETURNING "id"`,
      [id, who.userId, owner]
    );
    if (gone.length === 0) throw new Error(POST_NOT_YOURS);
  }

  /** Reply under `postId` as the caller. Kept as the server keeps a reply (a
   *  Post under its parent, its words in content rows), and PRIVATE: who
   *  reads it is who reads the top of its thread, never its own status. */
  async reply(postId: string, content: string, who: PostReader): Promise<void> {
    const { id } = await this.find(postId, who);
    const rows = splitContent(content);
    await this.db.query(
      `WITH post AS (
         INSERT INTO "Post" ("userId", "content", "status", "parentPostId", "updatedAt")
         VALUES ($1, $2, 'PRIVATE', $3, CURRENT_TIMESTAMP) RETURNING "id"
       )
       INSERT INTO "PostContent" ("postId", "seq", "text")
       SELECT post."id", t."seq", t."text"
         FROM post, unnest($4::text[]) WITH ORDINALITY AS t("text", "seq")`,
      [who.userId, rows[0] ?? '', id, rows]
    );
  }

  /** Everything people wrote on the file `uploadId`: the votes on its post,
   *  and its replies and reposts with what is under them, parents first. For
   *  Move to…, which copies a file into the other store (daemonVault.ts). */
  async dump(uploadId: string): Promise<ThreadDump> {
    const rows = await this.db.query<DumpRow & { depth: number }>(
      `WITH RECURSIVE tree AS (
         SELECT p."id", 0 AS "depth" FROM "Post" p JOIN "_postUploads" pu ON pu."A" = p."id" WHERE pu."B" = $1
         UNION ALL
         SELECT p."id", tree."depth" + 1 FROM "Post" p
           JOIN tree ON p."parentPostId" = tree."id" OR (tree."depth" = 0 AND p."repostId" = tree."id")
       )
       SELECT tree."depth", p."uuid"::text AS "uuid", p."userId", p."content", p."createdAt"::text AS "createdAt",
              (p."repostId" IS NOT NULL) AS "repost",
              (SELECT pp."uuid"::text FROM "Post" pp WHERE pp."id" = p."parentPostId") AS "parent",
              COALESCE((SELECT json_agg(pc."text" ORDER BY pc."seq") FROM "PostContent" pc
                         WHERE pc."postId" = p."id"), '[]'::json) AS "rows",
              COALESCE((SELECT json_agg(json_build_object('userId', v."userId", 'type', v."type"))
                          FROM "Vote" v WHERE v."postId" = p."id"), '[]'::json) AS "votes"
         FROM tree JOIN "Post" p ON p."id" = tree."id" ORDER BY tree."depth", p."id"`,
      [uploadId]
    );
    const [file, ...written] = rows;
    return { file: file?.uuid ?? null, votes: file?.votes ?? [], posts: written };
  }

  /** Put a dump on the file `uploadId`, a copy of the one it was read from:
   *  the id of the file's post, and each reply and repost under the copy's
   *  own post, by whoever wrote it, when they wrote it, with its votes. */
  async restore(uploadId: string, dump: ThreadDump): Promise<void> {
    const [top] = await this.db.query<{ id: number }>(
      'SELECT pu."A" AS "id" FROM "_postUploads" pu WHERE pu."B" = $1 ORDER BY pu."A" LIMIT 1',
      [uploadId]
    );
    if (!top || !dump.file) return;
    // The copy's post takes the id the file's post had, as its replies and
    // reposts keep theirs: a link made before the move still opens it, in
    // the store it is in now (runnerPosts.ts `fetchRunnerPost`).
    await this.db.query('UPDATE "Post" SET "uuid" = $2::uuid WHERE "id" = $1', [top.id, dump.file]);
    const ids = new Map<string, number>([[dump.file, top.id]]);
    const vote = (postId: number, votes: DumpVote[]) =>
      this.db.query(
        `INSERT INTO "Vote" ("postId", "userId", "type")
         SELECT $1, v."userId", v."type"::"VoteType" FROM json_to_recordset($2::json) AS v("userId" int, "type" text)
         ON CONFLICT DO NOTHING`,
        [postId, JSON.stringify(votes)]
      );
    await vote(top.id, dump.votes);
    for (const post of dump.posts) {
      // A repost names the file's post; a reply hangs under its parent.
      const parent = post.repost ? null : (ids.get(post.parent ?? '') ?? null);
      if (!post.repost && parent === null) continue;
      const [made] = await this.db.query<{ id: number }>(
        `WITH post AS (
           INSERT INTO "Post" ("uuid", "userId", "content", "status", "parentPostId", "repostId", "createdAt", "updatedAt")
           VALUES ($1::uuid, $2, $3, 'PRIVATE', $4, $5, $6::timestamp, CURRENT_TIMESTAMP) RETURNING "id"
         ), rows AS (
           INSERT INTO "PostContent" ("postId", "seq", "text")
           SELECT post."id", t."seq", t."text" FROM post, json_array_elements_text($7::json) WITH ORDINALITY AS t("text", "seq")
         )
         SELECT "id" FROM post`,
        [post.uuid, post.userId, post.content, parent, post.repost ? top.id : null, post.createdAt, JSON.stringify(post.rows)]
      );
      ids.set(post.uuid, made.id);
      await vote(made.id, post.votes);
    }
    await this.db.query(
      `UPDATE "Post" p SET "voteCount" = (
         SELECT count(*) FILTER (WHERE v."type" = 'UPVOTE') - count(*) FILTER (WHERE v."type" = 'DOWNVOTE')
           FROM "Vote" v WHERE v."postId" = p."id")
        WHERE p."id" = ANY($1::int[])`,
      [[...ids.values()]]
    );
  }
}
