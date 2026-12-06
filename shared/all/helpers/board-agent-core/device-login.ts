import type { DeviceLoginCli } from '../../domains/electron';
import { createAnsiStripper } from './ansi';
import type { AgentAuthResult } from './claude-login';
import type { ExecTarget } from './exec';
import {
  loginCredentialsExist,
  startLoginExec,
  stopLoginExec
} from './login-exec';
import { PROVIDERS } from './providers';

// One-click device sign-in for the CLIs that poll their maker themselves
// (Codex, Grok): `<cli> login --device-auth` in its own tmux session, so
// nothing is pasted back, unlike Claude.

/** The CLIs this flow signs in, and how each one's login reads. */
const DEVICE_LOGINS: Record<
  DeviceLoginCli,
  { needsCode: boolean; picker: RegExp | null }
> = {
  codex: { needsCode: true, picker: null },
  // grok 2.0.13 first asks "Choose a sign-in method" (Cursor, then Grok) and
  // prints only a URL, no code. Its sign-in pages go through cursor.com.
  grok: { needsCode: false, picker: /Choose a sign-in method/i }
};

export type { DeviceLoginCli };

// The printed one-time code, like "XX31-72R43". Scoped to the "code" mention
// first; the bare-token fallback needs 4+ chars a side so "GPT-5" can't match.
const CODE_LINE_RE = /code[^\n]*\n\s*([A-Z0-9]{4,10}(?:-[A-Z0-9]{4,10})+)/i;
const CODE_TOKEN_RE = /\b([A-Z0-9]{4,10}-[A-Z0-9]{4,10})\b/;

export class DeviceLoginFlow {
  private output = '';
  private strip = createAnsiStripper();
  private startResolver: ((r: { url: string; code: string }) => void) | null =
    null;
  private startRejecter: ((err: Error) => void) | null = null;
  private settled = false;
  // Set before start()'s first await so overlapping starts can't race.
  private inFlight = false;
  // Which start() this flow is on. The flow is reused, and the login session's
  // name is the same every time: an earlier run's late close, error or
  // verification checks it and leaves a newer run alone.
  private attempt = 0;
  private picked = false;

  constructor(
    private cli: DeviceLoginCli,
    private spaceSlug: string,
    // Where this space runs commands; the CLI writes its credential into the
    // target's provider state dir, which every other mode reads.
    private target: ExecTarget,
    private onDone: (result: AgentAuthResult) => void
  ) {}

  private get label(): string {
    return PROVIDERS[this.cli].label;
  }

  get active(): boolean {
    return this.inFlight && !this.settled;
  }

  /** Start the login and resolve with the URL and one-time code to show.
   *  Completion arrives later via onDone, once the CLI's polling settles. */
  async start(): Promise<{ url: string; code: string }> {
    if (this.active) {
      throw new Error(`A ${this.label} sign-in is already running.`);
    }
    this.reset();
    this.inFlight = true;
    const attempt = ++this.attempt;
    const current = () => attempt === this.attempt;

    // Created before any await so cancel()/fail() can always release start();
    // the noop catch avoids an unhandled rejection mid-setup.
    const startPromise = new Promise<{ url: string; code: string }>(
      (resolve, reject) => {
        this.startResolver = resolve;
        this.startRejecter = reject;
      }
    );
    startPromise.catch(() => {});

    try {
      const { session } = await startLoginExec({
        provider: this.cli,
        spaceSlug: this.spaceSlug,
        target: this.target,
        cmd: [PROVIDERS[this.cli].bin, 'login', '--device-auth']
      });
      // Cancelled and started again meanwhile: the newer start owns the
      // login session now, and this one touches nothing of it.
      if (!current()) throw new Error(`${this.label} sign-in cancelled.`);

      session.onData((chunk: Buffer) => {
        if (!current()) return;
        this.onData(chunk, attempt);
        // Grok's method picker: Down to "Sign in with Grok", then Enter.
        const { picker } = DEVICE_LOGINS[this.cli];
        if (picker && !this.picked && picker.test(this.output)) {
          this.picked = true;
          session.write('\x1b[B\r');
        }
      });
      session.onError(() => {
        if (current()) this.fail(`${this.label} sign-in connection dropped.`);
      });
      session.onClose(() => {
        if (current()) void this.onClose(attempt);
      });
    } catch (err) {
      // Cancelled mid-setup (or cancelled and started again): report the
      // cancel, not the induced error.
      if (this.settled || !current()) {
        throw new Error(`${this.label} sign-in cancelled.`);
      }
      this.settled = true;
      this.startResolver = null;
      this.startRejecter = null;
      await this.cleanup();
      throw err;
    }

    return startPromise;
  }

  async cancel(): Promise<void> {
    if (this.settled) return;
    this.settled = true;
    // A cancel while start() is still awaiting the URL/code must release it.
    if (this.startRejecter) {
      const reject = this.startRejecter;
      this.startResolver = null;
      this.startRejecter = null;
      reject(new Error(`${this.label} sign-in cancelled.`));
    }
    await this.cleanup();
  }

  private onData(chunk: Buffer, attempt: number): void {
    this.output += this.strip(chunk.toString('utf-8'));
    if (this.output.length > 200_000) {
      this.output = this.output.slice(-100_000);
    }

    if (this.startResolver) {
      // The CLI prints the verification URL and the one-time code together
      // (grok prints no code); resolve start() once both are visible.
      const url = this.output.match(/https:\/\/[^\s\x00-\x1f]+/)?.[0];
      const code = DEVICE_LOGINS[this.cli].needsCode
        ? (this.output.match(CODE_LINE_RE)?.[1] ??
          this.output.match(CODE_TOKEN_RE)?.[1])
        : '';
      if (url && code !== undefined) {
        const resolve = this.startResolver;
        this.startResolver = null;
        this.startRejecter = null;
        resolve({ url: url.replace(/[.,;)\]]+$/, ''), code });
      }
      return;
    }

    if (this.settled) return;

    // The CLI polls its maker itself and prints the outcome ("Successfully
    // logged in", grok's "✓ Signed in"); the status check in
    // verifyAndComplete stays the ground truth.
    if (/success|logged in|✓ signed in/i.test(this.output)) {
      this.settled = true;
      void this.verifyAndComplete('', attempt);
    }
  }

  // Process ended (or success was printed): the CLI's own status check is
  // the ground truth for whether the sign-in worked.
  private async verifyAndComplete(
    failTail: string,
    attempt: number
  ): Promise<void> {
    const ok = await loginCredentialsExist(this.cli, this.target);
    // Started again while this was checked: the cleanup would kill the new
    // run's session (same name), and this answer is no longer the one asked.
    if (attempt !== this.attempt) return;
    await this.cleanup();
    this.onDone(
      ok
        ? { status: 'complete' }
        : {
            status: 'error',
            message:
              failTail || `${this.label} sign-in ended without signing in.`
          }
    );
  }

  private async onClose(attempt: number): Promise<void> {
    if (this.settled) return;
    const tail = this.output.trim().slice(-300);
    // CLI exited before printing the URL/code: release start()'s await.
    if (this.startRejecter) {
      this.fail(tail || `${this.label} sign-in ended unexpectedly.`);
      return;
    }
    this.settled = true;
    await this.verifyAndComplete(tail, attempt);
  }

  private fail(message: string): void {
    if (this.settled) return;
    this.settled = true;
    if (this.startRejecter) {
      const reject = this.startRejecter;
      this.startResolver = null;
      this.startRejecter = null;
      reject(new Error(message));
      void this.cleanup();
      return;
    }
    void this.cleanup();
    this.onDone({ status: 'error', message });
  }

  private async cleanup(): Promise<void> {
    // Killed by session name; the flow completes in the browser, so nothing
    // is typed back past the picker and the handle is not worth keeping.
    await stopLoginExec(this.target, this.cli, this.spaceSlug);
  }

  private reset(): void {
    this.output = '';
    this.picked = false;
    this.strip = createAnsiStripper();
    this.settled = false;
    this.startResolver = null;
    this.startRejecter = null;
  }
}
