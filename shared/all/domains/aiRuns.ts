// AI jobs as the AI connector reports them (.specs/ai-connector.md "What a
// job is") and server AI jobs as the AI panel lists them (.specs/ai-runs.md
// "Server AI jobs"). One row shape for every kind, and one plain line per row
// (`say`) that any AI can read aloud as it stands.

/** A server AI job still `RUNNING` after this long was lost to a restart. */
export const AI_RUN_LOST_MS = 60 * 60_000;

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
  | 'server';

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
