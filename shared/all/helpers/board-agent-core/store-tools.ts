// The board MCP's agent store tools (.specs/ai-account.md "Agent store
// tools"): their definitions, as the agent lists them. The runner answers
// them itself, like the session tools (session-card-tools.ts), through the
// store service (apps/runner/src/store/agentTools.ts): Runner only, inside
// the board's grant, each call in the store's audit log. Also the
// gatekeeper's calendar tool, which sits behind the person's account too.

export const STORE_TOOLS = [
  {
    name: 'store_search',
    description:
      "Search the files the owner shared with this board from their runner's Runner store (never the Vault). query matches by meaning, or by words in a file's name or text. Each hit's uploadId is what store_read takes.",
    inputSchema: {
      type: 'object',
      properties: { query: { type: 'string', minLength: 1, maxLength: 500 } },
      required: ['query'],
      additionalProperties: false
    },
    annotations: { readOnlyHint: true, openWorldHint: false }
  },
  {
    name: 'store_read',
    description: "Read the text of one file the owner shared with this board from their runner's Runner store. uploadId is from store_search.",
    inputSchema: {
      type: 'object',
      properties: { uploadId: { type: 'string', minLength: 1, maxLength: 100 } },
      required: ['uploadId'],
      additionalProperties: false
    },
    annotations: { readOnlyHint: true, openWorldHint: false }
  },
  // Not a store tool: the gatekeeper's (apps/runner/src/gatekeeper), in the
  // person's account too, answered through the same call. Times only.
  {
    name: 'calendar_free_slots',
    description:
      "When the owner is busy and free, from their Apple Calendar on this runner's Mac: busy blocks and free gaps only, never titles, people, places or notes. from and to are ISO 8601 times with an offset (default: now to a week ahead, 31 days at most); minMinutes is the shortest free gap to list (default 30).",
    inputSchema: {
      type: 'object',
      properties: {
        from: { type: 'string', maxLength: 40 },
        to: { type: 'string', maxLength: 40 },
        minMinutes: { type: 'integer', minimum: 5, maximum: 1440 }
      },
      additionalProperties: false
    },
    annotations: { readOnlyHint: true, openWorldHint: false }
  }
] as const;

export const CALENDAR_TOOL = 'calendar_free_slots';

export type StoreToolContext = { board: string; session: string; verified: boolean };
export type AgentStoreCall = (tool: string, args: Record<string, unknown>, ctx: StoreToolContext) => Promise<{ text: string; isError: boolean }>;

export const STORE_TOOL_NAMES: ReadonlySet<string> = new Set(STORE_TOOLS.map((t) => t.name));
