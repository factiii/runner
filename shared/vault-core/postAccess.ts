import type { RunnerStoreName } from '@shared/all/domains/electron';

// Who may read a post (.specs/factiiis.md → Sharing, Jon 2026-12-30). One
// rule for Factiii's server and a runner's store, so the same share opens
// the same posts in both:
//
//   a person reads a post they own; one that is public, where they reach
//   the place it is kept (on Factiii today's public rules, on a runner
//   anyone let onto that runner, never the internet); and one that carries a
//   factiii its owner shared with them, by name or through a board they are
//   on, private or not.
//
// The Vault is never shared (.specs/vault.md rule 2): only its owner reads
// it, whatever a share row says.
//
// `mayReadPost` is the rule itself. `sharedPostSql` is its share half as SQL,
// run by both databases (the tables are the same: `FactiiiShare`,
// `PostFactiiiCount`); `readablePostSql` is the whole rule for a runner's
// reader.

/** Where a post is kept: Factiii, or one of a runner's two stores. */
export type PostStore = 'factiii' | RunnerStoreName;

/** A `FactiiiShare` row: `ownerId` shared `factiiiId` with one person or
 *  with every member of one board. */
export type FactiiiShareRow = {
  factiiiId: number;
  ownerId: number;
  userId: number | null;
  spaceId: number | null;
};

export type PostReadFacts = {
  /** Post.userId. */
  ownerId: number;
  /** Post.status is PUBLISHED. */
  isPublic: boolean;
  /** The factiiis it is tagged with (PostFactiiiCount), by anyone or any AI. */
  factiiiIds: readonly number[];
};

export type PostViewer = {
  userId: number;
  /** The boards they are a joined member of. */
  spaceIds: readonly number[];
  /** They may read what is public where the post is kept: on Factiii the
   *  public rules passed; on a runner they are let onto it. */
  reachesStore: boolean;
};

/** Whether `share` names `viewer`, directly or through one of their boards. */
export const shareReaches = (share: FactiiiShareRow, viewer: PostViewer): boolean =>
  (share.userId !== null && share.userId === viewer.userId) ||
  (share.spaceId !== null && viewer.spaceIds.includes(share.spaceId));

export function mayReadPost(
  post: PostReadFacts,
  viewer: PostViewer,
  shares: readonly FactiiiShareRow[],
  store: PostStore = 'factiii'
): boolean {
  if (post.ownerId === viewer.userId) return true;
  if (store === 'vault') return false;
  if (post.isPublic && viewer.reachesStore) return true;
  return shares.some(
    (share) =>
      share.ownerId === post.ownerId &&
      post.factiiiIds.includes(share.factiiiId) &&
      shareReaches(share, viewer)
  );
}

/**
 * Whether `viewer` may answer a post: reply under it, vote on it, repost it
 * inside its store (Jon 2026-12-30). Whoever may read a post may answer it,
 * and nobody else; in the Vault that is its owner alone. Answering is all
 * it opens: adding, deleting or changing someone else's post stays refused.
 * A reply is answered by whoever may read the post at the top of its thread.
 */
export const mayAnswerPost = mayReadPost;

/** Whole numbers only, so they can be written into SQL as they are. */
const ints = (ids: readonly number[]): number[] =>
  ids.filter((id) => Number.isSafeInteger(id));

/**
 * The share half of the rule as SQL: true when the post row aliased `post`
 * carries a factiii its owner shared with `viewerId` or with one of
 * `spaceIds`. The ids are written in as numbers (anything else is dropped),
 * so the text needs no parameters and reads the same in Prisma's raw SQL and
 * in the runner's.
 */
export function sharedPostSql(
  post: string,
  viewerId: number,
  spaceIds: readonly number[]
): string {
  const [viewer] = ints([viewerId]);
  if (viewer === undefined) return 'FALSE';
  return `EXISTS (
    SELECT 1 FROM "PostFactiiiCount" sc
      JOIN "FactiiiShare" fs ON fs."factiiiId" = sc."factiiiId"
     WHERE sc."postId" = ${post}."id" AND sc."count" > 0
       AND fs."ownerId" = ${post}."userId"
       AND (fs."userId" = ${viewer}
            OR fs."spaceId" = ANY(ARRAY[${ints(spaceIds).join(',')}]::int[])))`;
}

/** The rule for someone who is let onto a runner and is not its owner, over
 *  the post row aliased `post`: public there, or shared with them. */
export const readablePostSql = (
  post: string,
  viewerId: number,
  spaceIds: readonly number[]
): string =>
  `(${post}."status" = 'PUBLISHED' OR ${sharedPostSql(post, viewerId, spaceIds)})`;
