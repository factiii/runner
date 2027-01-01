import { z } from 'zod';

import type { RunnerAttention } from '../../domains/electron';
import type { ExecTarget } from './exec';
import { AGENT_PROVIDERS, type AgentProvider, PROVIDERS } from './providers';

// Watching the CLIs' own sign-ins (Claude Code, Codex, Grok), so the owner is
// told to sign in again (.specs/runner-window.md "Sign in again"). Local and
// free: the CLI's own status command, and what a run it refused said. State
// and an end date only: no token is read, kept or sent.

export type CliSigninState = {
  signedIn: boolean;
  /** When the CLI says the sign-in ends (ISO); null when it does not say. */
  expiresAt: string | null;
};

const statusSchema = z.record(z.string(), z.unknown());

/** Ask the CLI whether it is signed in here, since on macOS the token is in
 *  the keychain. The env var is explicit: `sh()` skips `agentEnv()`. A CLI
 *  that is not installed reads signed out. */
export async function signinState(
  target: ExecTarget,
  provider: AgentProvider
): Promise<CliSigninState> {
  const { status } = PROVIDERS[provider];
  try {
    const out = await target.sh(status.command);
    // No field means the command signals by exit code, and sh() already threw
    // if it was non-zero.
    if (!status.field) return { signedIn: true, expiresAt: null };
    // Shell init can print ahead of the JSON; take the last object.
    const parsed = statusSchema.safeParse(
      JSON.parse(out.slice(out.indexOf('{'), out.lastIndexOf('}') + 1))
    );
    if (!parsed.success) return { signedIn: false, expiresAt: null };
    const expires = status.expiresField && parsed.data[status.expiresField];
    return {
      signedIn: parsed.data[status.field] === true,
      expiresAt:
        typeof expires === 'string' && !Number.isNaN(Date.parse(expires))
          ? expires
          : null
    };
  } catch {
    return { signedIn: false, expiresAt: null };
  }
}

/** Only the start of a failed run's text is read: the CLI's own refusal is
 *  short, and a long answer that only talks about logins is not one. */
const REFUSAL_HEAD = 400;

/** What the CLIs print when the account refuses the sign-in they hold:
 *  Claude Code's "Please run /login" and "OAuth token has expired", Codex's
 *  "refresh token ... sign in again" and 401, and "Not logged in". Grok's own
 *  words are not known (not checked against a signed-out grok): it is caught
 *  by the 401 and "not authenticated" forms only. */
const REFUSAL =
  /please run \/login|not logged in|not authenticated|oauth token (has expired|revoked|is invalid)|authentication_error|refresh token|(sign|log) ?in again|\b401\b[^\n]*unauthori[sz]ed|unauthori[sz]ed[^\n]*\b401\b/i;

/** Whether a failed run's message is the account refusing the sign-in. */
export const isAuthFailure = (message: string): boolean =>
  REFUSAL.test(message.slice(0, REFUSAL_HEAD));

/** A signed-in answer is asked again after this long, so a sign-in that ended
 *  shows without a restart. The status commands answer in about 0.1s. */
const RECHECK_MS = 5 * 60_000;

type Seen = CliSigninState & {
  at: number;
  /** It was signed in and now is not, with no sign-out made here. */
  lapsed: boolean;
  /** A run was refused for its sign-in, whatever the status command says (a
   *  sign-in revoked at the account still reads signed in locally). */
  refused: boolean;
};

const UNSEEN: Seen = {
  signedIn: false,
  expiresAt: null,
  at: 0,
  lapsed: false,
  refused: false
};

export class CliSigninWatch {
  private seen: Partial<Record<AgentProvider, Seen>> = {};

  constructor(
    private probe: typeof signinState = signinState,
    private now: () => number = Date.now
  ) {}

  /** Whether the CLI is signed in. Signed out is asked every time (a login
   *  in a terminal can flip it); signed in is kept for `RECHECK_MS`. */
  async signedIn(target: ExecTarget, cli: AgentProvider): Promise<boolean> {
    const last = this.seen[cli] ?? UNSEEN;
    if (last.signedIn && this.now() - last.at < RECHECK_MS) return true;
    const state = await this.probe(target, cli);
    this.seen[cli] = {
      ...state,
      at: this.now(),
      lapsed: !state.signedIn && (last.signedIn || last.lapsed),
      refused: last.refused
    };
    return state.signedIn;
  }

  /** Signed in or out through the runner: nothing to tell the owner. Asked
   *  again on the next read, which also brings the new end date. */
  set(cli: AgentProvider, signedIn: boolean): void {
    this.seen[cli] = { ...UNSEEN, signedIn };
  }

  /** A headless run ended: one the account refused marks the CLI, and one
   *  that worked clears the mark. */
  ran(cli: AgentProvider, failure: string | null): void {
    const refused = failure !== null && isAuthFailure(failure);
    if (failure !== null && !refused) return;
    const last = this.seen[cli] ?? UNSEEN;
    if (last.refused !== refused) this.seen[cli] = { ...last, refused };
  }

  /** The attention answer's part, from what was last seen (`refresh` asks
   *  first). Only the CLIs with something to say. */
  attention(): NonNullable<RunnerAttention['cliSignins']> {
    const out: NonNullable<RunnerAttention['cliSignins']> = {};
    for (const cli of AGENT_PROVIDERS) {
      const s = this.seen[cli];
      if (!s) continue;
      const again = s.lapsed || s.refused;
      if (again || s.expiresAt) out[cli] = { again, expiresAt: s.expiresAt };
    }
    return out;
  }

  async refresh(target: ExecTarget): Promise<void> {
    await Promise.all(AGENT_PROVIDERS.map((cli) => this.signedIn(target, cli)));
  }
}

/** The process's one watch: every board on a runner shares the one set of CLI
 *  homes (agent-homes.ts), so one board's refused run is every board's. */
export const cliSigninWatch = new CliSigninWatch();
