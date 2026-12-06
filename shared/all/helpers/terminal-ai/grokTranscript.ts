// The chat view of a Grok conversation: Grok's own session store read the
// way chatTranscript.ts reads Claude Code's, into the same ChatEvents.
//
// Grok (2.0.13) keeps each conversation in
// `$GROK_HOME/agent-host/sessions/<id>/session.sqlite`, whether the turn ran
// headless (`grok -p`, chatRun.ts) or in the terminal. It is a store of
// records keyed by their sha256 (`cursorDiskKV`, `agentKv:blob:<hex>`):
// - `ItemTable`'s `agentHost:sessionManifest` names the latest root record
//   (`latestRootBlobIdHex`), rewritten after every step of a turn.
// - The root is protobuf. It opens with field 1 repeated, the hashes of the
//   conversation's messages in order (`0a 20` + 32 bytes each), then other
//   fields (token counts, the folder, request ids).
// - Each message is JSON, as the model was sent it: `system`; `user` (the
//   typed text inside `<user_query>`, beside injected `<user_info>`,
//   `<system_reminder>` and `<timestamp>`); `assistant` (`text`, `reasoning`
//   and `tool-call` parts); `tool` (`tool-result` parts).
// GROK_LINES_SCRIPT turns that into one JSON line per message,
// `{"id":<hash>,"message":{...}}`, so the chat reads it from a byte offset as
// it reads the others' files. The history is the model's: a /compact puts
// its summary in place of what came before.
//
// `grok export` prints the same conversation as Markdown, but without tool
// results or ids, and takes a second or two a call: too slow to poll. sqlite3
// is on every Mac and most Linux hosts, and runs on the session's ExecTarget
// like the rest of the chat's reads.

import { type ChatEvent, resultPreview, toolSummary } from './chatTranscript';

type Row = Record<string, unknown>;

const str = (v: unknown): string => (typeof v === 'string' ? v : '');

// The messages of the conversation in "$f", oldest first, but its system
// prompt: one JSON line each, into "$t" (chatTranscript.ts scriptFor).
// Opened read-write: a database Grok has closed has no -shm file, which a
// read-only open cannot make. query_only keeps it from ever writing.
export const GROK_LINES_SCRIPT = `sqlite3 -batch -cmd 'PRAGMA query_only=1' -cmd '.timeout 2000' "$f" > "$t" 2>/dev/null <<'SQL' || exit 0
WITH RECURSIVE
root(v) AS (
  SELECT value FROM cursorDiskKV WHERE key = 'agentKv:blob:' || (
    SELECT json_extract(CAST(value AS TEXT), '$.latestRootBlobIdHex')
    FROM ItemTable WHERE key = 'agentHost:sessionManifest')),
ids(n, id) AS (
  SELECT 0, NULL
  UNION ALL
  SELECT n + 1, lower(hex(substr(v, 3 + 34 * n, 32))) FROM ids, root
  WHERE substr(v, 1 + 34 * n, 2) = x'0a20')
SELECT json_object('id', ids.id, 'message', json(CAST(b.value AS TEXT)))
FROM ids JOIN cursorDiskKV b ON b.key = 'agentKv:blob:' || ids.id
WHERE json_valid(CAST(b.value AS TEXT))
  AND json_extract(CAST(b.value AS TEXT), '$.role') <> 'system'
ORDER BY ids.n;
SQL`;

/** Grok's tool names, as the chat names Claude's (codexTranscript.ts does
 *  the same for Codex). Anything else keeps its own name. */
const TOOL_NAMES: Record<string, string> = {
  Shell: 'Bash',
  StrReplace: 'Edit'
};

const QUERY_RE = /<user_query>\n?([\s\S]*?)\n?<\/user_query>/;

/** What the person typed in a user message: the `<user_query>` of its text
 *  parts. Empty for one Grok injected whole (`<user_info>`, a reminder). */
function typed(content: unknown): string {
  const parts = Array.isArray(content) ? content : [{ text: content }];
  return parts
    .map((p: Row) => QUERY_RE.exec(str(p.text))?.[1] ?? '')
    .filter(Boolean)
    .join('\n')
    .trim();
}

/** The chat's events in one line of GROK_LINES_SCRIPT's output. */
export function parseGrokLine(line: string): ChatEvent[] {
  let row: Row;
  try {
    const parsed: unknown = JSON.parse(line);
    if (!parsed || typeof parsed !== 'object') return [];
    row = parsed as Row;
  } catch {
    return [];
  }
  const id = str(row.id);
  const message = (row.message ?? {}) as Row;
  const content = message.content;
  if (message.role === 'user') {
    const text = typed(content);
    return text ? [{ type: 'user', id, text, time: '' }] : [];
  }
  if (!Array.isArray(content)) return [];
  const events: ChatEvent[] = [];
  content.forEach((part: Row, n) => {
    const key = `${id}:${n}`;
    if (part.type === 'text' && str(part.text).trim()) {
      events.push({
        type: 'assistant',
        id: key,
        text: str(part.text).trim(),
        time: ''
      });
    } else if (part.type === 'tool-call') {
      const name = str(part.toolName);
      events.push({
        type: 'tool',
        id: key,
        toolId: str(part.toolCallId),
        name: TOOL_NAMES[name] ?? name,
        summary: toolSummary(part.args ?? part.input),
        time: ''
      });
    } else if (part.type === 'tool-result') {
      // Whether it failed is on the message, as Grok's own record of it.
      const cursor = ((message.providerOptions as Row | undefined)?.cursor ??
        {}) as Row;
      const result = part.result;
      events.push({
        type: 'tool-result',
        id: key,
        toolId: str(part.toolCallId),
        isError:
          part.isError === true ||
          (cursor.highLevelToolCallResult as Row | undefined)?.isError === true,
        preview: resultPreview(
          typeof result === 'string' ? result : JSON.stringify(result ?? '')
        )
      });
    }
  });
  return events;
}
