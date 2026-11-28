import { z } from 'zod';

import { MANAGED_ROLES } from '../domains/memberManager';

// spaceMembers.* (the member manager, .specs/spaces.md → "Member manager").

export const spaceMembersListInputSchema = z.object({
  spaceSlug: z.string(),
  // @username or name; empty lists everyone.
  query: z.string().trim().max(100).optional(),
  cursor: z.number().int().positive().optional()
});

export const spaceMembersSetRoleInputSchema = z.object({
  spaceSlug: z.string(),
  userId: z.number().int().positive(),
  role: z.enum(MANAGED_ROLES),
  on: z.boolean()
});

export const spaceMembersRemoveInputSchema = z.object({
  spaceSlug: z.string(),
  userId: z.number().int().positive()
});
