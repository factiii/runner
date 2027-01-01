import type {
  RunnerChangeSet,
  RunnerFileChange,
  RunnerVaultFile,
  RunnerVaultNote
} from '@shared/all/domains/electron';
import { CHANGES_ASKED_STEP, CHANGES_NOT_ASKED_STEP } from '@shared/all/domains/runnerFiles';
import {
  describeToolCall,
  describeToolResult,
  isResearchTool,
  ontologyPage,
  parseToolInput,
  researchToolDefs,
  type ResearchToolName,
  researchToolNames
} from '@shared/all/helpers/researchTools';
import type { RunnerCategoryTree } from '@shared/all/validators';
import { z } from 'zod';

import type { AskTools } from './ask';
import type { AuditAction } from './audit';
import { containsPattern } from '@shared/vault-core/like';

import type { VaultDb } from './db';
import { DRAFTS, proposeChangesInput, writeDraftInput } from './folderChanges';
import { utc } from './posts';
import { askTerms, notKeep, underFolder, type VaultCaller } from './service';

// Ask's research tools on a runner (.specs/runner-vault-ask.md "Ask with a
// runner's model"): the cloud Ask's file tools (shared/all/helpers/
// researchTools.ts), the same names, inputs and result shapes, over the
// runner's own database. Claude and Codex reach them through the turn's MCP
// server (askMcp.ts), Ollama as function tools (askEngines.ts); every call is
// labelled in Ask's work line as the cloud labels it.
//
// Whose rows a tool reads is the caller's Vault access (vault-core/access.ts): the
// files of everyone it reads (`readers`), and its own notes. The tag and
// category tools name categories from Factiii's tree, which the app sends
// with the turn (the runner keeps only ids); without it they are not
// offered. save_research is the owner's alone, as every note is.
//
// The web and skill tools need Factiii, so a runner has none of them.

/** search_my_files's hits (the cloud's SEARCH_LIMIT), and how much of each
 *  row's text a hit carries. */
const SEARCH_HITS = 8;
const HIT_CHARS = 1_200;
/** list_my_files's page, the cloud's. */
const LIST_FILES = 200;
/** search_my_tags's hits and each one's snippet, the cloud's. */
const TAG_HITS = 20;
const SNIPPET_CHARS = 1_200;
/** read_my_file's cut, the cloud's READ_CHAR_LIMIT. */
const READ_CHARS = 24_000;

/** The caller's rows: a file of anyone it reads, or a note of its own (a
 *  post with no upload). `u` is the post's upload, LEFT JOINed. */
const MINE = `p."status" IN ('PRIVATE', 'PUBLISHED') AND p."parentPostId" IS NULL
  AND ((u."id" IS NOT NULL AND u."userId" = ANY($1::int[])) OR (u."id" IS NULL AND p."userId" = $2))`;
/** MINE inside a folder chat's folder (`$n`, underFolder's pattern; null
 *  for the whole store): its files only, and no note. Never a folder's
 *  placeholder. */
const mineIn = (n: number) => `p."status" IN ('PRIVATE', 'PUBLISHED') AND p."parentPostId" IS NULL
  AND ((u."id" IS NOT NULL AND u."userId" = ANY($1::int[]) AND ${notKeep('u."name"')}
        AND ($${n}::text IS NULL OR u."name" LIKE $${n}))
       OR (u."id" IS NULL AND p."userId" = $2 AND $${n}::text IS NULL))`;
const POST_UPLOAD = `LEFT JOIN "_postUploads" pu ON pu."A" = p."id"
  LEFT JOIN "Upload" u ON u."id" = pu."B"`;

/** search_my_files's hit, as the cloud's (a note's `uploadId` is null). */
type Hit = {
  uploadId: string | null;
  postUuid: string;
  name: string | null;
  page: number | null;
  text: string;
  syncedAt: string;
  distance: number | null;
};

const HIT_COLUMNS = `u."id" AS "uploadId", p."uuid"::text AS "postUuid",
  COALESCE(u."name", p."title") AS "name", pc."page", left(pc."text", ${HIT_CHARS}) AS "text",
  ${utc('COALESCE(u."createdAt", p."createdAt")')} AS "syncedAt"`;

/** The rows the tools read: the runner's database, and the embedder a
 *  search's query is embedded with (null when it is not there). */
export class VaultAskTools {
  constructor(
    private readonly db: VaultDb,
    private readonly embed: (text: string) => Promise<number[] | null>
  ) {}

  /**
   * search_my_files: by meaning, the rows nearest the query, as the cloud
   * searches; `exact`, the rows whose file name or text holds it. With no
   * embedder the words are the whole search: the query, then its longer
   * words one by one (askTerms), as Oakbox's search on a runner falls back.
   */
  async searchFiles(
    { readers, caller, folder = null }: VaultCaller,
    query: string,
    exact: boolean
  ): Promise<Hit[]> {
    const under = underFolder(folder);
    const vector = exact ? null : await this.embed(query);
    if (vector) {
      const rows = await this.db.query<Hit>(
        `SELECT ${HIT_COLUMNS}, (sv."vector" <=> $3::halfvec)::float8 AS "distance"
           FROM "SearchVector" sv
           JOIN "PostContent" pc ON pc."id" = sv."postContentId"
           JOIN "Post" p ON p."id" = pc."postId"
           ${POST_UPLOAD}
          WHERE ${mineIn(5)}
          ORDER BY "distance" ASC, pc."id" ASC
          LIMIT $4`,
        [readers, Number(caller), `[${vector.join(',')}]`, SEARCH_HITS, under]
      );
      return rows.map((row) => ({ ...row, distance: Number(row.distance) }));
    }
    const words = async (text: string) =>
      this.db.query<Hit>(
        `SELECT ${HIT_COLUMNS}, NULL::float8 AS "distance"
           FROM "PostContent" pc
           JOIN "Post" p ON p."id" = pc."postId"
           ${POST_UPLOAD}
          WHERE ${mineIn(5)}
            AND (COALESCE(u."name", p."title") ILIKE $3 OR pc."text" ILIKE $3)
          ORDER BY COALESCE(u."createdAt", p."createdAt") DESC, pc."seq" ASC
          LIMIT $4`,
        [readers, Number(caller), containsPattern(text), SEARCH_HITS, under]
      );
    const found = await words(query.trim());
    if (exact || found.length > 0) return found;
    for (const term of askTerms(query)) {
      const hits = await words(term);
      if (hits.length > 0) return hits;
    }
    return [];
  }

  /** list_my_files: every file the caller reads, newest first; in a folder
   *  chat, those under its folder. */
  async listFiles({ readers, folder = null }: VaultCaller) {
    return this.db.query<{
      uploadId: string;
      postUuid: string;
      name: string | null;
      type: string;
      transcriptSource: string | null;
      syncedAt: string;
      chunks: number;
    }>(
      `SELECT u."id" AS "uploadId", p."uuid"::text AS "postUuid", u."name",
              u."type"::text AS "type", u."transcriptSource"::text AS "transcriptSource",
              ${utc('u."createdAt"')} AS "syncedAt",
              (SELECT count(*)::int FROM "SearchVector" s
                 JOIN "PostContent" c ON c."id" = s."postContentId"
                WHERE c."postId" = p."id") AS "chunks"
         FROM "Upload" u
         JOIN "_postUploads" pu ON pu."B" = u."id"
         JOIN "Post" p ON p."id" = pu."A"
        WHERE u."userId" = ANY($1::int[]) AND p."parentPostId" IS NULL AND p."status" IN ('PRIVATE', 'PUBLISHED')
          AND ($3::text IS NULL OR u."name" LIKE $3) AND ${notKeep('u."name"')}
        ORDER BY u."createdAt" DESC, u."id" DESC
        LIMIT $2`,
      [readers, LIST_FILES, underFolder(folder)]
    );
  }

  /** How many of the caller's posts carry each category, by id. */
  private async tagCounts(
    { readers, caller }: VaultCaller,
    factiiiIds: number[] | null
  ): Promise<Map<number, number>> {
    const rows = await this.db.query<{ factiiiId: number; posts: number }>(
      `SELECT c."factiiiId", count(DISTINCT p."id")::int AS "posts"
         FROM "PostFactiiiCount" c
         JOIN "Post" p ON p."id" = c."postId"
         ${POST_UPLOAD}
        WHERE ${MINE} AND ($3::int[] IS NULL OR c."factiiiId" = ANY($3::int[]))
        GROUP BY c."factiiiId"`,
      [readers, Number(caller), factiiiIds]
    );
    return new Map(rows.map((row) => [Number(row.factiiiId), row.posts]));
  }

  /** list_my_tags: every category on the caller's posts that the tree
   *  names, with how many carry it. */
  async listTags(entered: VaultCaller, tree: RunnerCategoryTree) {
    const names = new Map(tree.nodes.map((node) => [node.id, node.name]));
    const counts = await this.tagCounts(entered, null);
    return [...counts]
      .flatMap(([id, posts]) => {
        const name = names.get(id);
        return name ? [{ name, posts }] : [];
      })
      .sort((a, b) => b.posts - a.posts || a.name.localeCompare(b.name));
  }

  /** search_my_tags: the caller's posts tagged with the category named
   *  `factiii`, newest first, each with every category it carries. */
  async searchTags({ readers, caller }: VaultCaller, tree: RunnerCategoryTree, factiii: string) {
    const wanted = factiii.trim().toLowerCase();
    const ids = tree.nodes.filter((node) => node.name.toLowerCase() === wanted).map((n) => n.id);
    if (ids.length === 0) return [];
    const rows = await this.db.query<{
      uploadId: string | null;
      postUuid: string;
      title: string | null;
      factiiiIds: number[];
      createdAt: string;
      snippet: string;
    }>(
      `SELECT u."id" AS "uploadId", p."uuid"::text AS "postUuid", p."title",
              (SELECT array_agg(DISTINCT c2."factiiiId") FROM "PostFactiiiCount" c2
                WHERE c2."postId" = p."id") AS "factiiiIds",
              ${utc('p."createdAt"')} AS "createdAt",
              left(p."content", ${SNIPPET_CHARS}) AS "snippet"
         FROM "Post" p
         ${POST_UPLOAD}
        WHERE ${MINE}
          AND EXISTS (SELECT 1 FROM "PostFactiiiCount" c
                       WHERE c."postId" = p."id" AND c."factiiiId" = ANY($3::int[]))
        ORDER BY p."createdAt" DESC, p."id" DESC
        LIMIT $4`,
      [readers, Number(caller), ids, TAG_HITS]
    );
    const names = new Map(tree.nodes.map((node) => [node.id, node.name]));
    return rows.map(({ factiiiIds, ...row }) => ({
      ...row,
      factiiis: (factiiiIds ?? [])
        .flatMap((id) => names.get(Number(id)) ?? [])
        .sort()
        .join(', ')
    }));
  }

  /** list_my_ontology: the tree's roots, their rules, what hangs under
   *  each, and how many of the caller's posts each caught. */
  async listOntology(
    entered: VaultCaller,
    tree: RunnerCategoryTree,
    opts: { query?: string; cursor?: number; limit?: number }
  ) {
    const byId = new Map(tree.nodes.map((node) => [node.id, node]));
    const roots = tree.roots.flatMap((id) => byId.get(id) ?? []);
    roots.sort((a, b) => a.name.localeCompare(b.name));
    const childrenOf = new Map<number, string[]>();
    for (const edge of tree.edges) {
      const child = byId.get(edge.childId);
      if (child) childrenOf.set(edge.parentId, [...(childrenOf.get(edge.parentId) ?? []), child.name]);
    }
    return ontologyPage(
      roots,
      (rootId) => childrenOf.get(rootId) ?? [],
      (rootIds) => this.tagCounts(entered, rootIds),
      opts
    );
  }
}

/** What one turn's tools run with. */
export type AskToolsContext = {
  tools: VaultAskTools;
  entered: VaultCaller;
  /** One file's text for the caller, cut at `chars` (RunnerVault.askText). */
  read(id: string, chars: number): Promise<{ file: RunnerVaultFile; text: string } | null>;
  /** The tree's categories, when the app sent it. */
  categories?: RunnerCategoryTree;
  /** Keep a note; null for a turn that may not (a member's). */
  save: ((title: string, body: string) => Promise<RunnerVaultNote>) | null;
  /** A step in Ask's work line. */
  step(label: string): void;
  /** A file a tool read: one of the turn's sources. */
  onRead(file: RunnerVaultFile): void;
  /** A line in the store's audit log (audit.ts): what a tool did, never
   *  what it was asked or what it read. */
  audit?(action: AuditAction, file?: { id: string; name: string } | null, result?: string): void;
  /** A folder chat's write tools (folderChanges.ts): a draft is written at
   *  once, anything else only asked for. `propose` is null on a turn of
   *  someone who may not have file changes approved (not the owner). */
  changes?: {
    draft(input: z.infer<typeof writeDraftInput>): Promise<RunnerFileChange[]>;
    propose: ((input: z.infer<typeof proposeChangesInput>) => Promise<RunnerChangeSet>) | null;
  };
};

/** A folder chat's two write tools, as the models read them
 *  (.specs/runner-chat-files.md "Tools"). */
const WRITE_TOOLS = {
  write_draft: {
    description:
      'Save a document as a text file in this folder’s Drafts, only when the user asks for a document, a file or a draft, or a long piece to keep. Your reply must still contain the content itself. This is the only way you write a file. It replaces a draft of the same name.',
    input: writeDraftInput,
    label: 'Writing a draft…'
  },
  propose_changes: {
    description:
      'Ask the owner to rename, move, remove or replace files in this folder. Nothing changes until they say yes, so say in your reply that the changes are waiting for their OK. Files are named by the uploadId that list_my_files and search_my_files give. Once per reply.',
    input: proposeChangesInput,
    label: CHANGES_ASKED_STEP
  }
} as const;
type WriteToolName = keyof typeof WRITE_TOOLS;
const isWriteTool = (name: string): name is WriteToolName =>
  Object.prototype.hasOwnProperty.call(WRITE_TOOLS, name);

const writeToolDef = (name: WriteToolName): AskTools['defs'][number] => {
  const { properties, required } = z.toJSONSchema(WRITE_TOOLS[name].input) as {
    properties?: Record<string, unknown>;
    required?: string[];
  };
  return {
    name,
    description: WRITE_TOOLS[name].description,
    input_schema: { type: 'object', properties: properties ?? {}, ...(required?.length ? { required } : {}) }
  };
};

const failed = (err: unknown): string => `Tool failed: ${err instanceof Error ? err.message : String(err)}`;
/** What the model is told after a refused propose_changes. */
const NOT_ASKED =
  'Nothing was proposed: the owner was asked nothing and no approval is pending. Do not say the changes are waiting for approval; say they could not be proposed, or call propose_changes again with a valid input.';

const TAG_TOOLS: ResearchToolName[] = ['search_my_tags', 'list_my_tags', 'list_my_ontology'];

/**
 * One turn's tools: the cloud's file tools this turn may use, in the cloud's
 * order, as the models read them, and `call`, which runs one and answers it
 * as the cloud does: JSON, or "Tool failed: …". Each call is two steps in the
 * work line, as on the cloud: what it is doing (describeToolCall), then
 * what it found (describeToolResult).
 */
export function askResearchTools(ctx: AskToolsContext): AskTools {
  // A folder chat (.specs/runner-chat-files.md "Tools") has the file tools
  // only: no tags, no ontology, no notes.
  const folderChat = Boolean(ctx.entered.folder);
  const offered = researchToolNames('files').filter(
    (name) =>
      (name !== 'save_research' || (ctx.save !== null && !folderChat)) &&
      (!TAG_TOOLS.includes(name) || (ctx.categories !== undefined && !folderChat))
  );

  // `args` has passed the tool's own schema (parseToolInput).
  const run = async (name: ResearchToolName, args: Record<string, unknown>): Promise<unknown> => {
    const tree = ctx.categories as RunnerCategoryTree;
    switch (name) {
      case 'search_my_files':
        ctx.audit?.('search');
        return ctx.tools.searchFiles(ctx.entered, String(args.query), args.exact === true);
      case 'list_my_files':
        ctx.audit?.('search');
        return ctx.tools.listFiles(ctx.entered);
      case 'search_my_tags':
        return ctx.tools.searchTags(ctx.entered, tree, String(args.factiii));
      case 'list_my_tags':
        return ctx.tools.listTags(ctx.entered, tree);
      case 'list_my_ontology':
        return ctx.tools.listOntology(ctx.entered, tree, {
          ...(typeof args.query === 'string' ? { query: args.query } : {}),
          ...(typeof args.cursor === 'number' ? { cursor: args.cursor } : {}),
          ...(typeof args.limit === 'number' ? { limit: args.limit } : {})
        });
      case 'read_my_file': {
        // One past the cut, to tell a whole file from a cut one.
        const got = await ctx.read(String(args.uploadId), READ_CHARS + 1);
        if (!got) {
          ctx.audit?.('read', { id: String(args.uploadId), name: '' }, 'refused');
          return { error: 'No such file for this user.' };
        }
        ctx.audit?.('read', got.file);
        ctx.onRead(got.file);
        return {
          name: got.file.name,
          text: got.text.slice(0, READ_CHARS),
          truncated: got.text.length > READ_CHARS
        };
      }
      case 'save_research': {
        if (!ctx.save) throw new Error('Only the owner of this runner keeps notes on it.');
        const note = await ctx.save(String(args.title), String(args.body));
        return { postUuid: note.id, title: note.title };
      }
      default:
        throw new Error(`No tool named ${name}.`);
    }
  };

  // A folder chat's write tools: a draft for anyone in it, an ask for
  // changes on the owner's turn only.
  const writes: WriteToolName[] = ctx.changes
    ? ['write_draft', ...(ctx.changes.propose ? (['propose_changes'] as const) : [])]
    : [];
  let asked = false;
  const write = async (name: WriteToolName, input: unknown): Promise<string> => {
    const changes = ctx.changes;
    if (!changes || !writes.includes(name)) return `Tool failed: no tool named ${name}.`;
    try {
      if (name === 'write_draft') {
        ctx.step(WRITE_TOOLS[name].label);
        const rows = await changes.draft(writeDraftInput.parse(input ?? {}));
        const draft = rows[rows.length - 1];
        ctx.audit?.('draft', { id: draft.uploadId, name: draft.path });
        return JSON.stringify({
          uploadId: draft.uploadId,
          name: draft.path,
          // What the model does next (ask.ts DRAFT_RULE).
          next: `Saved. Now give the content itself in your reply, then one line: "Also saved as ${draft.path.slice(draft.path.indexOf(`/${DRAFTS}/`) + 1)}".`
        });
      }
      if (asked || !changes.propose) throw new Error('You already asked in this reply. Wait for the answer.');
      const set = await changes.propose(proposeChangesInput.parse(input ?? {}));
      asked = true;
      // Only once there is a question to answer: a refused ask never reads
      // as waiting.
      ctx.step(WRITE_TOOLS[name].label);
      for (const row of set.rows) {
        if (row.op !== 'kept') ctx.audit?.('propose', { id: row.uploadId, name: row.path });
      }
      return JSON.stringify({ asked: set.question, status: 'Waiting for the owner’s OK. Nothing has changed yet.' });
    } catch (err) {
      ctx.audit?.(name === 'write_draft' ? 'draft' : 'propose', null, 'refused');
      if (name === 'write_draft' || asked) return failed(err);
      // A refused ask left no question for the owner: a model must not go
      // on to say one is waiting.
      ctx.step(CHANGES_NOT_ASKED_STEP);
      return `${failed(err)} ${NOT_ASKED}`;
    }
  };

  return {
    defs: [...researchToolDefs(offered), ...writes.map(writeToolDef)],
    async call(name, input) {
      if (isWriteTool(name)) return write(name, input);
      ctx.step(describeToolCall(name, input).label);
      let out: string;
      if (!isResearchTool(name) || !offered.includes(name)) {
        out = `Tool failed: no tool named ${name}.`;
      } else {
        const parsed = parseToolInput(name, input);
        out = parsed.ok
          ? await run(name, parsed.input as Record<string, unknown>).then(
              (result) => JSON.stringify(result),
              failed
            )
          : `Tool failed: ${parsed.error}`;
      }
      const outcome = describeToolResult(name, input, out);
      if (outcome) ctx.step(outcome);
      return out;
    }
  };
}
