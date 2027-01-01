import { z } from 'zod';

/** The longest search the server reads. The search boxes stop taking input
 *  there, and a longer one (a pasted `/search?q=` link) is cut to it. */
export const SEARCH_QUERY_MAX_LENGTH = 200;

// `search.semantic`'s query. Too long is never an error: it is cut.
export const searchQuerySchema = z
  .string()
  .trim()
  .min(1)
  .transform((query) => query.slice(0, SEARCH_QUERY_MAX_LENGTH));
