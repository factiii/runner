import crypto from 'crypto';

import type { JobDef } from './jobs';

// The rules of the unattended tier (.specs/runner-secrets-unattended.md),
// pure: which secret may enter it, and whether a job may run on it with
// nobody there. No file, no key and no value passes through here; the store
// is host-secrets.ts ("The unattended tier") and the board's state is
// secrets-unattended.ts.
//
// Every rule answers a refusal in words or null, and a refusal is never an
// error to the caller of a job: the call is then an ordinary gated one.

/** Unattended runs a board takes in one hour. Past it a call is gated. */
export const UNATTENDED_RUNS_PER_HOUR = 60;
/** The longest `timeoutMin` a job may have and still run unattended. */
export const UNATTENDED_TIMEOUT_MAX_MIN = 30;

/** The names GitHub tooling reads a token from. Never in the tier: with none
 *  stored the runner's own GitHub connection stands in for them, and that
 *  token can push. (secrets-run.ts GITHUB_TOKEN_KEYS, repeated here so the
 *  rules import nothing that runs a command.) */
const GITHUB_TOKEN_NAMES: ReadonlySet<string> = new Set([
  'GH_TOKEN',
  'GITHUB_TOKEN'
]);

type TierJob = Pick<
  JobDef,
  | 'name'
  | 'command'
  | 'keys'
  | 'files'
  | 'params'
  | 'timeoutMin'
  | 'dangerous'
  | 'target'
  | 'unattended'
>;

/**
 * What the owner's allow of a job is pinned to: a sha256 of what the job
 * runs and what it may read. Any change to one of these ends the allow, so
 * an edited command, an added key or a loosened param pattern is gated again
 * until the owner allows it again. The scripts a command runs are NOT in it.
 */
export function jobDigest(
  def: Pick<
    JobDef,
    'name' | 'command' | 'keys' | 'files' | 'params' | 'timeoutMin'
  >
): string {
  const params = Object.entries(def.params).sort(([a], [b]) =>
    a.localeCompare(b)
  );
  return crypto
    .createHash('sha256')
    .update(
      JSON.stringify([
        def.name,
        def.command,
        def.keys,
        def.files,
        params,
        def.timeoutMin
      ])
    )
    .digest('hex');
}

/** The jobs that make `name` unfit for the tier: marked `dangerous` or
 *  holding a `target`, and naming it as a key or a file. */
const writeJobsNaming = (name: string, jobs: TierJob[]): string[] =>
  jobs
    .filter((job) => job.dangerous === true || job.target !== undefined)
    .filter((job) => job.keys.includes(name) || job.files.includes(name))
    .map((job) => job.name);

/**
 * Why `name` may not be in the unattended tier, or null. Refused whatever
 * the owner types:
 * - a name a `dangerous` job or a job with a `target` names: that job
 *   changes production with it, so it is not read-scoped;
 * - a name in `required-variables.json`: a server env value;
 * - `GH_TOKEN` / `GITHUB_TOKEN`;
 * - a file secret that is an env file (`envFile`).
 * That is what forces a separate read-scoped credential under a new name.
 * `jobs` null (jobs.json could not be read) refuses every name.
 */
export function tierRefusal(
  name: string,
  opts: { jobs: TierJob[] | null; required: string[]; envFile?: boolean }
): string | null {
  if (opts.jobs === null) {
    return `The jobs on the default branch could not be read, so ${name} cannot be checked against them.`;
  }
  if (GITHUB_TOKEN_NAMES.has(name)) {
    return `${name} can push to the repository, so it stays gated. Store a read-only token under another name (GH_TOKEN_RO) for jobs that only read.`;
  }
  const writers = writeJobsNaming(name, opts.jobs);
  if (writers.length > 0) {
    return `${name} is used by ${writers.join(', ')}, which changes production or needs the owner's approval, so it stays gated. Store a read-only credential under another name for jobs that only read.`;
  }
  if (opts.required.includes(name)) {
    return `${name} is a server environment value (required-variables.json), so it stays gated.`;
  }
  if (opts.envFile) {
    return `${name} is an env file, so it stays gated.`;
  }
  return null;
}

/** The board's tier as the run rule sees it. */
export type TierView = {
  /** The tier's file names this board (an allow written for another board
   *  opens nothing here). */
  board: string;
  on: boolean;
  /** Lock now paused it, until the next password answer on this board. */
  paused: boolean;
  /** Job name -> the digest the owner allowed. */
  allows: Record<string, string>;
  keys: readonly string[];
  files: readonly string[];
  /** Unattended runs on this board in the last hour. */
  runsLastHour: number;
};

/** What a job's own definition rules out, whatever the board's tier holds:
 *  it must ask, and never be dangerous, hold a target or run long. */
export function definitionRefusal(def: TierJob): string | null {
  if (def.unattended !== true) return 'the job does not ask to run unattended';
  if (def.dangerous === true) return 'the job is marked dangerous';
  if (def.target !== undefined) return `the job changes ${def.target}`;
  if (def.timeoutMin > UNATTENDED_TIMEOUT_MAX_MIN) {
    return `the job may run longer than ${UNATTENDED_TIMEOUT_MAX_MIN} minutes`;
  }
  return null;
}

/**
 * Why a call of `def` is gated, or null when it runs unattended: the
 * mixed-job rule. `tier` null is a board with no tier, or one whose tier
 * file does not read (fail closed). Checked at each call, on the definition
 * from the default branch.
 */
export function unattendedRefusal(
  def: TierJob,
  opts: {
    board: string;
    tier: TierView | null;
    jobs: TierJob[];
    required: string[];
  }
): string | null {
  const byDefinition = definitionRefusal(def);
  if (byDefinition) return byDefinition;
  const { tier } = opts;
  if (!tier) return 'this board has no unattended tier';
  if (tier.board !== opts.board) {
    return 'the unattended tier here was written for another board';
  }
  if (!tier.on) return 'the unattended tier is off';
  if (tier.paused) return 'the unattended tier is paused (Lock now)';
  const gatedKey = def.keys.find((key) => !tier.keys.includes(key));
  if (gatedKey) return `${gatedKey} is not in the unattended tier`;
  const gatedFile = def.files.find((file) => !tier.files.includes(file));
  if (gatedFile) return `${gatedFile} is not in the unattended tier`;
  // A name that got in before a write job named it is treated as gated.
  for (const name of [...def.keys, ...def.files]) {
    if (tierRefusal(name, { jobs: opts.jobs, required: opts.required })) {
      return `${name} may not be in the unattended tier any more`;
    }
  }
  const allowed = tier.allows[def.name];
  if (!allowed) return 'the owner has not allowed this job';
  if (allowed !== jobDigest(def)) {
    return 'the job changed since the owner allowed it';
  }
  if (tier.runsLastHour >= UNATTENDED_RUNS_PER_HOUR) {
    return `over ${UNATTENDED_RUNS_PER_HOUR} unattended runs this hour`;
  }
  return null;
}
