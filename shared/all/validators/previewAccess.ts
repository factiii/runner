import { z } from 'zod';

// Private previews (.specs/preview-access.md).

/** A preview link's name: the one DNS label before `.factiii.org`. */
export const previewSubdomainSchema = z
  .string()
  .regex(/^[a-z0-9-]{1,63}$/, { message: 'Not a preview name' });

/** Owner only. `private: true` needs `spaceSlug`, a board the owner is in. */
export const previewAccessUpdateSchema = z.object({
  subdomain: previewSubdomainSchema,
  private: z.boolean(),
  spaceSlug: z.string().min(1).max(100).optional(),
  rotateKey: z.boolean().optional()
});

/** The preview page to go back to once signed in. */
export const previewLoginSchema = z.object({
  to: z.string().url().max(2000)
});
