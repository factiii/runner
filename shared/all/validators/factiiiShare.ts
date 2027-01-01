import { z } from 'zod';

// Sharing a factiii with a person or a board (.specs/factiiis.md → Sharing).

/** The shares one account may hold, and so the most a runner is sent. */
export const MAX_FACTIII_SHARES = 2000;

const id = z.number().int().positive();

export const factiiiShareListSchema = z.object({ factiiiId: id });

/** Exactly one of a person (by username) and a board (by slug). */
export const factiiiShareAddSchema = z
  .object({
    factiiiId: id,
    username: z.string().trim().min(1).max(64).optional(),
    spaceSlug: z.string().trim().min(1).max(100).optional()
  })
  .refine((share) => Boolean(share.username) !== Boolean(share.spaceSlug), {
    message: 'Name a person or a board'
  });

export const factiiiShareRemoveSchema = z.object({ shareId: id });

/** One share as a runner keeps it: who or which board, by id. */
const runnerShareSchema = z
  .object({ factiiiId: id, userId: id.nullable(), spaceId: id.nullable() })
  .refine((share) => (share.userId === null) !== (share.spaceId === null));

/** `vaultFactiiiShares`: the owner's whole list, which replaces the
 *  runner's; with `prune`, only what the runner keeps and the list lacks
 *  goes. */
export const vaultFactiiiSharesSchema = z.object({
  shares: z.array(runnerShareSchema).max(MAX_FACTIII_SHARES),
  prune: z.boolean().optional()
});

/** `vaultPublicSet`: make the owner's files public on the runner (read by
 *  everyone let onto it), or private again. */
export const vaultPublicSetSchema = z.object({
  uploadIds: z.array(z.string().min(1).max(100)).min(1).max(500),
  isPublic: z.boolean()
});
