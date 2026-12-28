import fs from 'node:fs';
import path from 'node:path';

import { z } from 'zod';

import type { StoreToolContext } from '@shared/all/helpers/board-agent-core/store-tools';

import type { RunnerVault } from '../vault/service';

// The agent store tools (.specs/ai-account.md "Agent store tools"):
// `store_search` and `store_read` in the board MCP, for a session on the
// runner. Runner only, never the Vault; inside the folders the person
// granted that board (`store-grants.json` in the store service's runner
// dir, set only over the person's peer class); no SQL, no file path. Each
// call writes a line in Runner's audit log: the agent, board, session and
// what came back.
//
// The board and session are the runner's word (it proved the session with
// its token), and anything running as the AI account could claim another
// board: grants keep an honest runner's agents to their board, the same
// trust as the forwarded scope (spec "Threat model").

export const GRANTS_FILE = 'store-grants.json';
export const NO_GRANT = "This board has no folders of the runner's Runner store shared with its agents. The owner shares one in Factiii Desktop.";
export const VAULT_NEVER_AGENTS = 'The Vault is never read by agents: only Runner, in the folders shared with this board.';
const NO_RUNNER = 'This runner has no Runner store yet.';

const SEARCH_HITS = 8;
const READ_CHARS = 24_000;

const grantsSchema = z.object({
  boards: z.record(z.string(), z.object({ folders: z.array(z.string().min(1).max(500)).max(50) })).catch({})
});
export type StoreGrants = z.infer<typeof grantsSchema>;

export function readGrants(dir: string): StoreGrants {
  try {
    return grantsSchema.parse(JSON.parse(fs.readFileSync(path.join(dir, GRANTS_FILE), 'utf-8')));
  } catch {
    return { boards: {} };
  }
}

/** A folder as the store names it: no leading or trailing slash, no `..`. */
const cleanFolder = (folder: string): string | null => {
  const f = folder.trim().replace(/^\/+|\/+$/g, '');
  return f && !f.split('/').includes('..') ? f : null;
};

export function writeGrants(dir: string, input: unknown): StoreGrants {
  const parsed = grantsSchema.parse(input);
  const boards: StoreGrants['boards'] = {};
  for (const [slug, grant] of Object.entries(parsed.boards)) {
    const folders = [...new Set(grant.folders.map(cleanFolder).filter((f): f is string => !!f))];
    if (folders.length) boards[slug] = { folders };
  }
  const grants = { boards };
  fs.writeFileSync(path.join(dir, GRANTS_FILE), `${JSON.stringify(grants, null, 2)}\n`, { mode: 0o600 });
  return grants;
}

/** One agent tool call over Runner, inside `board`'s grant. */
export async function callStoreTool(opts: {
  store: RunnerVault | null;
  ownerUserId: string;
  grants: StoreGrants;
  tool: string;
  args: Record<string, unknown>;
  ctx: StoreToolContext;
}): Promise<{ text: string; isError: boolean }> {
  const { store, ctx, args } = opts;
  const refuse = (text: string) => ({ text, isError: true });
  if (args.store === 'vault') return refuse(VAULT_NEVER_AGENTS);
  const folders = opts.grants.boards[ctx.board]?.folders ?? [];
  if (!folders.length) return refuse(NO_GRANT);
  if (!store) return refuse(NO_RUNNER);
  const owner = await store.enter({ role: 'owner', userId: opts.ownerUserId, name: 'agent' });
  const actor = { userId: Number(opts.ownerUserId), who: `Agent on ${ctx.board}`, chatId: ctx.session || null, engine: 'agent' };

  if (opts.tool === 'store_search') {
    const query = typeof args.query === 'string' ? args.query.trim().slice(0, 500) : '';
    if (!query) return refuse('query is required.');
    const found = (await Promise.all(folders.map((folder) => store.askTools.searchFiles({ ...owner, folder }, query, false)))).flat();
    found.sort((a, b) => (a.distance ?? 0) - (b.distance ?? 0));
    const hits = found.slice(0, SEARCH_HITS);
    store.log([
      { ...actor, action: 'search', path: folders.join(', '), result: `${hits.length} hits${hits.length ? `: ${hits.map((h) => h.name ?? h.uploadId).join(', ')}` : ''}`.slice(0, 500) }
    ]);
    return { text: JSON.stringify(hits.map(({ uploadId, name, page, text }) => ({ uploadId, name, page, text }))), isError: false };
  }
  if (opts.tool === 'store_read') {
    const id = typeof args.uploadId === 'string' ? args.uploadId : '';
    for (const folder of folders) {
      const got = await store.askText(id, { ...owner, folder }, READ_CHARS + 1);
      if (!got) continue;
      store.log([{ ...actor, action: 'read', uploadId: got.file.id, path: got.file.name, result: `${Math.min(got.text.length, READ_CHARS)} chars` }]);
      return { text: JSON.stringify({ name: got.file.name, text: got.text.slice(0, READ_CHARS), truncated: got.text.length > READ_CHARS }), isError: false };
    }
    store.log([{ ...actor, action: 'read', uploadId: id.slice(0, 100), path: null, result: 'refused' }]);
    return refuse('No such file in the folders shared with this board.');
  }
  return refuse(`No store tool named ${opts.tool}.`);
}
