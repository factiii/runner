import { z } from 'zod';

// business.* (Business seats, .specs/business.md).

export const businessSpaceInputSchema = z.object({ spaceSlug: z.string() });
