import fs from 'fs/promises';
import path from 'path';
import { z } from 'zod';

import type { UnattendedState } from '../../domains/electron';
import type { AuditLog } from './audit';
import {
  createTier,
  healTier,
  moveSecretTier,
  openTier,
  spaceKeyDir,
  storedSecretFiles,
  storedSecretKeys,
  tierDir,
  tierExists,
  tierKeyCreatedAt,
  tierNames,
  type TierStore,
  unwrapIdentity
} from './host-secrets';
import type { JobDef } from './jobs';
import { isFailedPasswordAttempt } from './password-throttle';
import type { AuditVia, RunTier } from './secrets-run';
import {
  definitionRefusal,
  jobDigest,
  tierRefusal,
  type TierView,
  unattendedRefusal
} from './secrets-tier';
import type { WindowActor } from './secrets-window';

// One board's unattended tier (.specs/runner-secrets-unattended.md): whether
// it is on, which jobs the owner allowed on it, and the decision at each job
// call. The store and its key are host-secrets.ts ("The unattended tier");
// the rules are secrets-tier.ts. Both the in-process runner (engine.ts) and
// the ops half (apps/runner/src/ops/board.ts) build one per board.
//
// `unattended.json` beside the store holds the switch and the allows. It is
// plaintext: an allow is not a credential. Giving (on, an allow, a secret
// moved in) takes the board password, checked here; taking away (off, a
// revoke, the pause by Lock now) takes none. A file that does not read
// exactly as one, or that names another board, is no tier at all: every job
// is gated.
//
// With the ops user off, a process of the runner user can read the tier's
// key file and edit this one. That is the tier's stated limit, and why only
// read-scoped credentials may be in it (tierRefusal).

const TIER_FILE = 'unattended.json';
const HOUR_MS = 60 * 60_000;

const tierFileSchema = z
  .object({
    v: z.literal(1),
    /** The board this file was written for. */
    board: z.string(),
    on: z.boolean(),
    /** Lock now paused it; the next password answer on the board ends it. */
    paused: z.boolean().optional(),
    /** Job name -> the definition the owner allowed, by its digest. */
    jobs: z.record(
      z.string(),
      z
        .object({
          digest: z.string().regex(/^[0-9a-f]{64}$/),
          by: z.string(),
          at: z.string()
        })
        .strict()
    )
  })
  .strict();

type TierFile = z.infer<typeof tierFileSchema>;

/** Who did it, for the audit line. */
export type TierActor = { by: WindowActor; via: AuditVia };

export const NO_TIER_YET =
  'This board has no unattended tier yet. Turn it on first, with the board password.';

export class UnattendedTier {
  /** When each unattended run of the last hour started (the hourly cap).
   *  Memory only: a restart starts the count over. */
  private runs: number[] = [];
  /** When a job's last `unattended-refused` line was written. */
  private refusedAt = new Map<string, number>();
  /** One writer of unattended.json at a time. */
  private chain: Promise<unknown> = Promise.resolve();

  constructor(
    private opts: {
      spaceDir: string;
      /** The board's slug, written into the file and checked at each run. */
      board: string;
      audit: AuditLog;
      /** jobs.json on the default branch. */
      loadJobs: () => Promise<JobDef[]>;
      /** The names required-variables.json declares on the default branch. */
      requiredKeys: () => Promise<string[]>;
      now?: () => number;
    }
  ) {}

  private now(): number {
    return (this.opts.now ?? Date.now)();
  }

  private file(): string {
    return path.join(tierDir(this.opts.spaceDir), TIER_FILE);
  }

  /** The file as written, `null` when there is none, `'broken'` when it does
   *  not read as one (never half-trusted). */
  private async read(): Promise<TierFile | null | 'broken'> {
    let raw: string;
    try {
      raw = await fs.readFile(this.file(), 'utf-8');
    } catch (err) {
      return (err as NodeJS.ErrnoException).code === 'ENOENT' ? null : 'broken';
    }
    try {
      const parsed = tierFileSchema.safeParse(JSON.parse(raw));
      return parsed.success ? parsed.data : 'broken';
    } catch {
      return 'broken';
    }
  }

  private async write(next: TierFile): Promise<void> {
    const tmp = `${this.file()}.${process.pid}.tmp`;
    await fs.writeFile(tmp, `${JSON.stringify(next, null, 2)}\n`, {
      mode: 0o600
    });
    await fs.rename(tmp, this.file());
  }

  private locked<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.catch(() => undefined);
    return run;
  }

  /** The tier's file for a change to it, or the refusal. */
  private async current(): Promise<TierFile> {
    const file = await this.read();
    if (file === null || !(await tierExists(this.opts.spaceDir))) {
      throw new Error(NO_TIER_YET);
    }
    if (file === 'broken' || file.board !== this.opts.board) {
      throw new Error(
        "This board's unattended tier file does not read as its own. Turn the tier on again, with the board password, and allow each job again."
      );
    }
    return file;
  }

  private log(
    a: TierActor,
    action: Parameters<AuditLog['append']>[0]['action'],
    extra: {
      job?: string;
      keys?: string[];
      command?: string;
      detail?: string;
      unattended?: true;
    } = {}
  ): Promise<void> {
    return this.opts.audit.append({
      actor: a.by,
      via: a.via,
      action,
      job: extra.job ?? null,
      keys: extra.keys ?? [],
      command: extra.command ?? null,
      exitCode: null,
      durationMs: null,
      unlockedBy: null,
      ...(extra.detail ? { detail: extra.detail } : {}),
      ...(extra.unattended ? { unattended: true as const } : {})
    });
  }

  /** A wrong password is logged with who typed it, as every other password
   *  road does; the guess limit itself is the store's. */
  private async guarded<T>(
    a: TierActor,
    what: string,
    keys: string[],
    run: () => Promise<T>
  ): Promise<T> {
    try {
      return await run();
    } catch (err) {
      if (isFailedPasswordAttempt(err)) {
        await this.log(a, 'auth-failed', {
          keys,
          detail: `${err instanceof Error ? err.message : String(err)} (${what})`
        });
      }
      throw err;
    }
  }

  private runsLastHour(): number {
    const since = this.now() - HOUR_MS;
    this.runs = this.runs.filter((at) => at > since);
    return this.runs.length;
  }

  /** The tier as the run rule sees it; null with none, or one that does not
   *  read (fail closed). */
  private async view(): Promise<TierView | null> {
    const file = await this.read();
    if (file === null || file === 'broken') return null;
    if (!(await tierExists(this.opts.spaceDir))) return null;
    // A move that crashed half way is finished first; a throw here gates
    // the job (refusalFor).
    await healTier(this.opts.spaceDir);
    const names = await tierNames(this.opts.spaceDir);
    return {
      board: file.board,
      on: file.on,
      paused: file.paused === true,
      allows: Object.fromEntries(
        Object.entries(file.jobs).map(([job, allow]) => [job, allow.digest])
      ),
      keys: names.keys,
      files: names.files,
      runsLastHour: this.runsLastHour()
    };
  }

  /** Why a call of `def` is gated now, or null (secrets-tier.ts). Anything
   *  that cannot be read is a refusal. */
  private async refusalFor(
    def: JobDef,
    defs: JobDef[]
  ): Promise<string | null> {
    try {
      return unattendedRefusal(def, {
        board: this.opts.board,
        tier: await this.view(),
        jobs: defs,
        required: await this.opts.requiredKeys()
      });
    } catch {
      return 'the unattended tier could not be read';
    }
  }

  /**
   * The tier for one job spawn (authorizeAndRun). `unattended` is the
   * mixed-job rule: it answers the tier's store only when the call runs
   * unattended now, and writes the `unattended-run` line as it does.
   * Otherwise null, and the call is the ordinary gated one; a job that asked
   * to be unattended gets one `unattended-refused` line an hour saying why.
   */
  forJob(
    def: JobDef,
    defs: JobDef[],
    caller: WindowActor,
    via: AuditVia
  ): RunTier {
    return {
      ...this.forSession(),
      unattended: async () => {
        if (def.unattended !== true) return null;
        const a = { by: caller, via };
        let refusal = await this.refusalFor(def, defs);
        let store: TierStore | null = null;
        if (!refusal) {
          store = await openTier(this.opts.spaceDir).catch(() => null);
          if (!store) refusal = 'the unattended tier has no readable key';
        }
        if (!store) {
          const last = this.refusedAt.get(def.name) ?? 0;
          if (this.now() - last >= HOUR_MS) {
            this.refusedAt.set(def.name, this.now());
            await this.log(a, 'unattended-refused', {
              job: def.name,
              keys: [...def.keys, ...def.files],
              detail: refusal ?? undefined
            });
          }
          return null;
        }
        this.runs.push(this.now());
        await this.log(a, 'unattended-run', {
          job: def.name,
          keys: [...def.keys, ...def.files],
          command: def.command,
          unattended: true
        });
        return store;
      }
    };
  }

  /** The tier for a gated run that is not a job (a free command): it never
   *  runs unattended, but it gets a tier secret it names, after its prompt. */
  forSession(): RunTier {
    return {
      store: () =>
        healTier(this.opts.spaceDir)
          .then(() => openTier(this.opts.spaceDir))
          .catch(() => null),
      answered: (by, via) => this.resume({ by, via })
    };
  }

  /** Turn the tier on: the board password, always. The first time it also
   *  makes the store and its key (createTier). An on tier that was paused
   *  is running again. A file that did not read starts over with no allows. */
  enable(password: string, a: TierActor): Promise<void> {
    return this.locked(async () => {
      await this.guarded(a, 'unattended tier on', [], () =>
        createTier(this.opts.spaceDir, password)
      );
      const file = await this.read();
      const kept =
        file !== null && file !== 'broken' && file.board === this.opts.board
          ? file.jobs
          : {};
      await this.write({ v: 1, board: this.opts.board, on: true, jobs: kept });
      await this.log(a, 'unattended-on');
    });
  }

  /** Turn it off. No password: it only takes away. The store, its key and
   *  the allows stay, so turning it on again restores them. A paused tier
   *  turns off too, and its pause goes with it: the file is the one an
   *  unpaused Off writes (Jon, 2026-12-31). */
  disable(a: TierActor): Promise<void> {
    return this.locked(async () => {
      const { paused: _paused, ...file } = await this.current();
      if (!file.on) return;
      await this.write({ ...file, on: false });
      await this.log(a, 'unattended-off');
    });
  }

  /** Lock now: an on tier stops until a password holder next answers this
   *  board's gate (resume), or the owner turns it on again. True when it
   *  paused something. */
  pause(a: TierActor): Promise<boolean> {
    return this.locked(async () => {
      const file = await this.read();
      if (file === null || file === 'broken' || !file.on || file.paused) {
        return false;
      }
      await this.write({ ...file, paused: true });
      await this.log(a, 'unattended-off', { detail: 'paused by Lock now' });
      return true;
    });
  }

  private resume(a: TierActor): Promise<void> {
    return this.locked(async () => {
      const file = await this.read();
      // An off tier is not resumed: only the owner turns it on (enable).
      if (file === null || file === 'broken' || !file.on || !file.paused)
        return;
      const { paused: _paused, ...rest } = file;
      await this.write(rest);
      await this.log(a, 'unattended-on', {
        detail: 'resumed: a password holder answered'
      });
    });
  }

  /** Move one secret into the tier or back to gated (secretTierSet): the
   *  board password in both directions, and into the tier only a name
   *  tierRefusal lets through. Every outcome but a wrong password writes a
   *  `tier-set` line. */
  async move(
    move: { name: string; kind: 'env' | 'file'; to: 'gated' | 'unattended' },
    password: string,
    a: TierActor
  ): Promise<void> {
    const [jobs, required] = await Promise.all([
      this.opts.loadJobs().catch(() => null),
      this.opts.requiredKeys().catch(() => null)
    ]);
    const way =
      move.to === 'unattended' ? 'gated -> unattended' : 'unattended -> gated';
    const kind = move.kind === 'file' ? 'file; ' : '';
    try {
      await this.guarded(a, 'move a secret', [move.name], () =>
        moveSecretTier(this.opts.spaceDir, password, move, (envFile) =>
          // Either file unreadable refuses the move (jobs: null).
          tierRefusal(move.name, {
            jobs: required === null ? null : jobs,
            required: required ?? [],
            envFile
          })
        )
      );
    } catch (err) {
      if (!isFailedPasswordAttempt(err)) {
        await this.log(a, 'tier-set', {
          keys: [move.name],
          detail: `refused: ${kind}${way}: ${err instanceof Error ? err.message : String(err)}`
        });
      }
      throw err;
    }
    await this.log(a, 'tier-set', {
      keys: [move.name],
      detail: `${kind}${way}`
    });
  }

  /** The owner's allow of one job on this board, with the password: pinned
   *  to the definition on the default branch right now (jobDigest). */
  allow(job: string, password: string, a: TierActor): Promise<void> {
    return this.locked(async () => {
      await this.guarded(a, 'allow an unattended job', [], () =>
        unwrapIdentity(spaceKeyDir(this.opts.spaceDir), password)
      );
      const file = await this.current();
      const def = (await this.opts.loadJobs()).find((d) => d.name === job);
      if (!def) throw new Error(`"${job}" is not a job on this runner.`);
      // Only what the definition itself rules out: the tier being off, or a
      // key not in it yet, is checked at each call instead.
      const refusal = definitionRefusal(def);
      if (refusal) {
        throw new Error(`${job} cannot run unattended: ${refusal}.`);
      }
      const digest = jobDigest(def);
      await this.write({
        ...file,
        jobs: {
          ...file.jobs,
          [job]: {
            digest,
            by: a.by.name,
            at: new Date(this.now()).toISOString()
          }
        }
      });
      await this.log(a, 'unattended-allow', {
        job,
        keys: [...def.keys, ...def.files],
        command: def.command,
        detail: `digest ${digest.slice(0, 12)}`
      });
    });
  }

  /** Take one job's allow away. No password. */
  revoke(job: string, a: TierActor): Promise<void> {
    return this.locked(async () => {
      const file = await this.current();
      const allow = file.jobs[job];
      if (!allow) return;
      const { [job]: _gone, ...jobs } = file.jobs;
      await this.write({ ...file, jobs });
      await this.log(a, 'unattended-revoke', {
        job,
        detail: `digest ${allow.digest.slice(0, 12)}`
      });
    });
  }

  /** The owner's view: names, switches and each job's standing. Never a
   *  value or the key. `opsUser` is whether a session on this runner can
   *  read the tier's files (it cannot with the ops user on). */
  async state(opsUser: boolean): Promise<UnattendedState> {
    const file = await this.read();
    const exists = await tierExists(this.opts.spaceDir);
    await healTier(this.opts.spaceDir).catch(() => undefined);
    const names = await tierNames(this.opts.spaceDir);
    const mine =
      file !== null && file !== 'broken' && file.board === this.opts.board
        ? file
        : null;
    const [loaded, required, storedKeys, storedFiles] = await Promise.all([
      this.opts.loadJobs().catch(() => null),
      this.opts.requiredKeys().catch(() => null),
      storedSecretKeys(this.opts.spaceDir).catch(() => [] as string[]),
      storedSecretFiles(this.opts.spaceDir).catch(() => [] as string[])
    ]);
    const defs = loaded ?? [];
    // The move's own rule (move()), so the list says why before it is asked.
    const gated = (kind: 'env' | 'file', stored: string[], inTier: string[]) =>
      stored
        .filter((name) => !inTier.includes(name))
        .sort()
        .map((name) => ({
          name,
          kind,
          refusal: tierRefusal(name, {
            jobs: required === null ? null : loaded,
            required: required ?? []
          })
        }));
    const asked = defs.filter((d) => d.unattended === true);
    // An allow whose job is gone or no longer asks stays listed, so the
    // owner can take it away.
    const stale = Object.keys(mine?.jobs ?? {}).filter(
      (name) => !asked.some((d) => d.name === name)
    );
    return {
      exists,
      broken: exists && mine === null,
      on: mine?.on === true,
      paused: mine?.paused === true,
      opsUser,
      keys: names.keys,
      files: names.files,
      keyCreatedAt: await tierKeyCreatedAt(this.opts.spaceDir),
      runsLastHour: this.runsLastHour(),
      gated: [
        ...gated('env', storedKeys, names.keys),
        ...gated('file', storedFiles, names.files)
      ],
      jobs: [
        ...(await Promise.all(
          asked.map(async (def) => ({
            name: def.name,
            keys: [...def.keys, ...def.files],
            allowed: mine?.jobs[def.name] !== undefined,
            allowedBy: mine?.jobs[def.name]?.by ?? null,
            allowedAt: mine?.jobs[def.name]?.at ?? null,
            gatedBecause: await this.refusalFor(def, defs)
          }))
        )),
        ...stale.map((name) => ({
          name,
          keys: [],
          allowed: true,
          allowedBy: mine?.jobs[name]?.by ?? null,
          allowedAt: mine?.jobs[name]?.at ?? null,
          gatedBecause: 'the job no longer asks to run unattended'
        }))
      ]
    };
  }
}
