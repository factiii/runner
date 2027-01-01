import { z } from 'zod';

// Every ErrorType (apps/server/prisma/schema.prisma), in the order the chips
// on Admin > Infrastructure > Errors show them.
export const ERROR_TYPES = [
  'SLOW_QUERY',
  'DATABASE_ERROR',
  'SERVER_ERROR',
  'CLIENT_REPORTED',
  'SECURITY',
  'RESOURCE_USAGE',
  'OTHER'
] as const;
export type ErrorTypeName = (typeof ERROR_TYPES)[number];

export const ERROR_SEVERITIES = ['LOW', 'MEDIUM', 'CRITICAL'] as const;
export type ErrorSeverityName = (typeof ERROR_SEVERITIES)[number];

// The filters the errors page has picked. `types` left out = every type; an
// empty list = nothing, so "no chip ticked" never widens into "every type".
export const errorFilterSchema = z.object({
  types: z.array(z.enum(ERROR_TYPES)).max(ERROR_TYPES.length).optional(),
  severity: z.enum(ERROR_SEVERITIES).optional()
});

// The groups ticked on the page (or one, from a row's own button).
const ERROR_IDS_MAX = 500;
export const errorIdsSchema = z.object({
  errorIds: z.array(z.number().int().positive()).min(1).max(ERROR_IDS_MAX)
});

// By the group's key, not its id: the group may have been deleted since.
export const unignoreErrorSchema = z.object({
  type: z.enum(ERROR_TYPES),
  description: z.string().max(200)
});
