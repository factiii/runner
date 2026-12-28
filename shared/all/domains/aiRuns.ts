// AI jobs as the AI connector reports them (.specs/ai-connector.md "What a
// job is") and server AI jobs as the AI panel lists them (.specs/ai-runs.md
// "Server AI jobs"). One row shape for every kind, and one plain line per row
// (`say`) that any AI can read aloud as it stands.

/** A server AI job still `RUNNING` after this long was lost to a restart. */
export const AI_RUN_LOST_MS = 60 * 60_000;

/** An outside assistant (an McpConnection) that called the MCP this
 *  recently is a row of its own. Its lastUsedAt is written at most every
 *  5 minutes (helpers/mcpOAuth.ts), so one in use always shows. */
export const ASSISTANT_RECENT_MS = 10 * 60_000;

/** What pays for a server AI job. */
export type AiRunEngine = 'trons' | 'openrouter';

export type AiJobWhere =
  | { place: 'runner'; runner: string; name: string }
  | { place: 'factiii'; name: string };

export type AiJobKind =
  | 'session'
  | 'agent'
  | 'routine'
  | 'routineRun'
  | 'server'
  | 'assistant';

/** One row of the report. */
export type AiJob = {
  /** What read_session and message_session take. */
  id: string;
  kind: AiJobKind;
  where: AiJobWhere;
  /** claude, codex, grok, trons, openrouter; null when not known. */
  engine: string | null;
  state: string;
  /** One line: what its agent last said, else its title. */
  doing: string;
  board: string | null;
  card: string | null;
  /** message (goes into its inbox), run (a routine) or none, with why. */
  send: 'message' | 'run' | 'none';
  why?: string;
  /** The row as one spoken sentence. */
  say: string;
};

export const FACTIII_TRONS: AiJobWhere = {
  place: 'factiii',
  name: 'Factiii server, on Trons'
};
/** Where an outside assistant reaches Factiii: it runs on its own servers. */
export const FACTIII_MCP: AiJobWhere = {
  place: 'factiii',
  name: "Factiii's MCP"
};
export const FACTIII_OPENROUTER: AiJobWhere = {
  place: 'factiii',
  name: 'Factiii server, on your OpenRouter key'
};

const ENGINE_WORDS: Record<string, string> = {
  claude: 'Claude',
  codex: 'Codex',
  grok: 'Grok'
};

/** One plain sentence for a job: what it is, where, which AI, its state and
 *  what it is doing. `what` names it: "Code session", "Routine". */
export function sayJob(job: {
  what: string;
  title: string;
  where: AiJobWhere;
  engine: string | null;
  state: string;
  doing?: string;
}): string {
  const engine = job.engine ? ENGINE_WORDS[job.engine] : undefined;
  const doing =
    job.doing && job.doing !== job.title
      ? `, ${job.doing.trim().replace(/\.$/, '')}`
      : '';
  return `${job.what} "${job.title}" ${whereWords(job)}${engine ? `, ${engine}` : ''}: ${job.state}${doing}.`;
}

/** Where a job runs, read aloud: the runner's name, or the server and who
 *  pays. */
function whereWords(job: { where: AiJobWhere; engine: string | null }) {
  if (job.where.place === 'runner') return `on ${job.where.name}`;
  // An outside assistant: nothing of Factiii's runs it.
  if (!job.engine) return `on ${job.where.name}`;
  return job.engine === 'openrouter'
    ? 'on the server, your OpenRouter key'
    : 'on the server, Trons';
}

/** The report's opening line: how many jobs, by state. */
export function sayJobs(jobs: { state: string }[]): string {
  if (jobs.length === 0) return 'No AI jobs running.';
  const counts = new Map<string, number>();
  for (const job of jobs)
    counts.set(job.state, (counts.get(job.state) ?? 0) + 1);
  const parts = [...counts].map(([state, n]) => `${n} ${state}`);
  return `${jobs.length} AI job${jobs.length === 1 ? '' : 's'}: ${parts.join(', ')}.`;
}

/** One call carried from one AI job to another (`ai-run-talk`, to the
 *  person's `user-<id>` room; .todos/ai-runs.md "Who is talking to whom"):
 *  the two rows' ids and the tool, never the message. Not stored. */
export type AiRunTalk = { from: string; to: string; tool: string; at: number };

/** A session's row id in a talk: `r12:<session>` on a runner, `d:<session>`
 *  in the desktop app (a relay target `desktop:<userId>`). */
export const aiTalkSessionId = (target: string, session: string) =>
  target.startsWith('desktop:') ? `d:${session}` : `${target}:${session}`;

/** The same id for a session row of the AI sidebar (no runner: the desktop
 *  app's own). */
export const railTalkId = (runnerId: number | undefined, postId: string) =>
  runnerId === undefined ? `d:${postId}` : `r${runnerId}:${postId}`;

/** What a talk's end may land on, most specific first: its row (or a folded
 *  group listing it), then its place's header: `factiii` for an outside
 *  assistant or a server job, `local` for the desktop app, else its runner. */
export function aiTalkMarks(id: string): string[] {
  if (/^(c\d+|f:)/.test(id)) return [id, 'factiii'];
  if (id.startsWith('d:')) return [id, 'local'];
  return [id, id.split(':')[0]!];
}

/** How long one talk's dot takes from one row to the other (web and app). */
export const AI_TALK_MS = 1200;

/** Where on the list (its own y) a talk's end is drawn: the middle of the
 *  first mark on screen (`view`), else the first one's held to the edge. */
export function talkY(
  marks: { top: number; height: number }[],
  view: { top: number; bottom: number }
): number | null {
  const mid = (m: { top: number; height: number }) =>
    m.top + Math.min(m.height, 32) / 2;
  const seen = marks.find((m) => mid(m) >= view.top && mid(m) <= view.bottom);
  if (seen) return mid(seen);
  if (!marks[0]) return null;
  return Math.min(Math.max(mid(marks[0]), view.top), view.bottom);
}
