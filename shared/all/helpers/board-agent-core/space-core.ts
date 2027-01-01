import { timingSafeEqual } from 'crypto';
import { chmod, copyFile, mkdir, readFile, writeFile } from 'fs/promises';
import path from 'path';

import {
  type GitConnectionChoice,
  type PendingSecretsAuth,
  type RunnerJobInfo,
  type RunnerJobState,
  type RunnerJobTargetWait,
  type SecureStoreStatus,
  SETUP_LOG_PREFIX,
  type TerminalDefault
} from '../../domains/electron';
import { tunnelHasNonce } from '../card-ai/frpc';
import { likelyStoredAs } from '../similarSecretKey';
import { TERMINAL_FP_OPTION, terminalDigest } from '../terminal-ai/digest';
import { terminalInitScript } from '../terminal-ai/initScript';
import { markOnboardingComplete } from './agent';
import { cliHomes, linkPersonFiles } from './agent-homes';
import { AuditLog } from './audit';
import { type BoardMcpChannel, openBoardMcpRelay } from './board-mcp-relay';
import { CLIS } from './clis';
import { writeCodexConfig } from './codex-config';
import { type CodexAccess, resolveCodexAccess } from './codex-permissions';
import { removeDefaultHomeLeftovers } from './default-home-cleanup';
import {
  allocateSpacePorts,
  type ExecTarget,
  hostTarget,
  isSessionToken,
  newTunnelNonce,
  readLegacySpaceSecret,
  removeLegacySpaceSecret,
  tabOfSecretsToken,
  tabSecretsToken,
  tunnelOfRenewToken,
  tunnelRenewToken
} from './exec';
import {
  buildCloneUrl,
  ensurePrimaryClone,
  gitInDir,
  hasUnpublishedCommits,
  listRemoteBranches,
  listWorkNames,
  pruneWorktrees,
  setGitIdentity,
  setPrimaryCloneOrigin,
  setSessionCredentialHelper,
  stripCloneUrlCredentials
} from './git';
import {
  cleanTerminalCommand,
  resolveTerminalDefault
} from './git-connections';
import { checkDeployStatus, stripWorkspaceOriginToken } from './host-deploy';
import {
  adoptRunnerKey,
  ensureSecretsDir,
  readSecretMeta,
  spaceKeyDir,
  storedSecretFiles,
  storedSecretKeys
} from './host-secrets';
import { fileKeptBranchCard } from './kept-branch-card';
import { cliSigninWatch } from './signin-watch';
import { DEV_RUNNER_WRAPPER, devRunnerDir } from './ops-identity';
import { OPS_FREE_COMMAND_REFUSED } from './ops-link';
import {
  BOARD_MCP_BIN,
  pluginRoot,
  renderPlugin,
  SECRETS_BIN,
  SESSION_CONTEXT_BIN
} from './plugin';
import { sessionPortBlocks } from './port-blocks';
import {
  AGENT_PROVIDERS,
  type AgentProvider,
  codexMcpName,
  oneDriveMcpName,
  resolveProvider,
  SECRETS_TOKEN_ENV
} from './providers';
import { runnerDir } from './runner-dir';
import { describeSecret } from './secret-descriptions';
import {
  NO_BOARD_MCP,
  NO_GITHUB,
  NO_TUNNELS,
  type SecretsBridge,
  type SecretsKeyInfo,
  secretsSocketPath,
  startSecretsBridge
} from './secrets-bridge';
import { type SecretsCaller, SecretsGate, UNATTRIBUTED } from './secrets-gate';
import {
  writeClaudeSecretsRules,
  writeCodexSecretsRules
} from './secrets-permission';
import {
  authorizeAndRun,
  containedCwd,
  type RunTier
} from './secrets-run';
import { SessionWindows, UnlockWindow } from './secrets-window';
import type {
  AgentEventSink,
  CardAIConfig,
  ConfigProvider,
  ExtraRepo
} from './session';
import {
  ActivityTracker,
  extraRepoUsable,
  hasGithubApi,
  hasRepo
} from './session';
import { type SessionLinks, withSessionCardTools } from './session-card-tools';
import type { HypervisorHost } from './session-hypervisor';
import type { AgentStoreCall } from './store-tools';
import { repoPaths } from './spacePaths';
import { ensureRedis, ensureStateStore } from './state';
import {
  ensureTmuxResurrect,
  keepOneTmuxPane,
  respawnTmuxPane,
  resurrectRestore,
  safeTmuxName,
  setTmuxSessionEnv,
  setTmuxSessionOption,
  sourceTmuxConf,
  tmuxPanePaths,
  tmuxSessionEnvHas,
  tmuxSessionEnvValue,
  unclaimedTmuxRestores,
  withTmuxRestoreTurn
} from './tmux';
import { ensureToolchain, type RequestSudo } from './toolchain';

/** What the owner's prompt names as the asker for a session's token. */
const SESSION_ORIGIN = 'A session on this board';
/** The folder id for a repo added beside the main one: its GitHub name made
 *  safe for a folder, then `<owner>-<name>`, then a number, until it is not
 *  in `taken` (.specs/multi-repo-boards.md). */
function repoFolderId(repoUrl: string, taken: string[]): string {
  const [owner = '', name = ''] = repoIdentity(repoUrl).split('/').slice(-2);
  const safe = (s: string) => s.replace(/[^a-z0-9._-]/g, '-');
  const first = safe(name) || 'repo';
  if (!taken.includes(first)) return first;
  const second = safe(`${owner}-${name}`);
  let id = second;
  for (let n = 2; taken.includes(id); n++) id = `${second}-${n}`;
  return id;
}

/** `owner/name` of a GitHub URL, for sentences. */
export function repoName(repoUrl: string): string {
  return repoIdentity(repoUrl).split('/').slice(-2).join('/');
}

/** What `factiii-expose` takes for a tunnel name. */
const TUNNEL_NAME = /^[a-zA-Z0-9-]{1,80}$/;
/** Thrown at a renewal whose tunnel is gone or was replaced. */
export const TUNNEL_GONE =
  'That tunnel is no longer up here, so its credential is not renewed.';

/** How long a positive legacy-token check stands (space-core legacyTokenLive). */
const LEGACY_RECHECK_MS = 60_000;

/** Thrown at a board MCP caller whose session token is not the session's. */
const SESSION_MISMATCH =
  'This session token is not the one of the session it names. The board tools work for the session the runner started this shell in.';

/** A git URL reduced to host+path, so a clean and a token-bearing clone URL
 *  for the same repo compare equal. */
function repoIdentity(url: string): string {
  return url
    .replace(/^https?:\/\//, '')
    .replace(/^[^@/]*@/, '')
    .replace(/\.git$/, '')
    .replace(/\/+$/, '')
    .toLowerCase();
}

export interface SpaceCoreOptions {
  spaceSlug: string;
  /** Stable board id (slugs can change). Optional for back-compat with
   *  callers that only have the slug. */
  spaceId?: number;
  emitter: AgentEventSink;
  configProvider: ConfigProvider;
  /** The runner's access token: what the server's board MCP takes. Set on
   *  the headless runner; unset on desktop. A function when the token can
   *  change under a running engine (the runner refreshes it), so each use
   *  reads the current one. It is never copied into a session: the board MCP
   *  is relayed by this process over the secrets socket (.specs/runner-token.md,
   *  "Runner credential service"). */
  runnerToken?: string | (() => string);
  /** A frp-only credential for one tunnel, minted by the server
   *  (`runner:tunnel-token`), which `factiii-expose` asks for over the
   *  secrets socket when it opens one. Absent: the access token (a host or a
   *  server from before it). */
  tunnelCredential?: () => Promise<string>;
  /** factiii API base URL, for the server-hosted board MCP. */
  serverUrl?: string;
  /** Ask the owner for their sudo password when Initialize must install a
   *  system package. Only the runner's own toolchain commands use this. */
  requestSudo?: RequestSudo;
  /** Told once per new request on the secrets gate, so a shared runner can ask
   *  the server to push its approvers. Names only ever reach it. */
  onGateOpen?: (request: PendingSecretsAuth) => void;
  /** The runner's owner, server-vouched, as the actor of a job a session ON
   *  this runner calls through the bridge. Absent = an anonymous 'Owner'. */
  ownerActor?: () => { userId: string; name: string };
  /** The runner's boards and access levels, for the board MCP's hypervisor
   *  tools (session-hypervisor.ts). Set by the daemon, which holds every
   *  board's engine; absent on desktop, whose MCP has no hypervisor tools. */
  hypervisor?: HypervisorHost;
  /** The agent store tools (store-tools.ts): set by the daemon when the
   *  runner's stores sit behind the store service (AI account on). */
  storeTools?: AgentStoreCall;
  /** Where this board's sessions run, given the host target: the dev VM
   *  (.specs/dev-vm.md, apps/runner/src/devVm) when the runner turns it on.
   *  Absent: on this host, as always. What must stay on the host (sign-ins,
   *  the simulator) asks for `hostTarget()` instead. */
  sessionTarget?: (host: ExecTarget) => ExecTarget;
}

/** What the engine lends the bridge so a session on this runner can call
 *  jobs (secrets-bridge.ts job ops). Set by the engine; null until then. */
export type LocalJobs = {
  list: () => Promise<RunnerJobInfo[]>;
  call: (
    job: string,
    params: Record<string, string>,
    actor: { userId: string; name: string },
    from: string
  ) => Promise<{ callId: string }>;
  status: (
    callId: string,
    afterSeq: number
  ) => {
    state: RunnerJobState;
    exitCode: number | null;
    chunks: { seq: number; text: string }[];
    wait?: RunnerJobTargetWait;
  };
  cancel: (
    callId: string,
    actor: { userId: string; name: string }
  ) => Promise<{ cancelled: boolean }>;
};

/** Shared plumbing for both AI modes: config, workspace, setup, exec target.
 *  One instance, injected into both, so their config reads can't diverge. */
export class SpaceCore {
  readonly spaceSlug: string;
  readonly spaceId: number | null;
  readonly emitter: AgentEventSink;
  readonly configProvider: ConfigProvider;
  private readonly runnerTokenSource?: string | (() => string);
  private readonly tunnelCredential?: () => Promise<string>;
  readonly serverUrl?: string;
  readonly requestSudo?: RequestSudo;
  /** Everything this space's runner does that isn't a card session — Ask Board,
   *  deploys, setup, indexing, sign-ins. Lives here rather than on the engine
   *  so both mode engines and the core's own setup path can report. */
  readonly activity: ActivityTracker;

  // The sign-in cache is the process's one watch (signin-watch.ts): true
  // sticks for a few minutes, false is re-probed (an in-terminal login can
  // flip it).
  setLoggedIn(provider: AgentProvider, value: boolean): void {
    cliSigninWatch.set(provider, value);
  }

  /** The runner's access token as it is right now. Private: nothing outside
   *  reads it, and what in here does (the `board-mcp` op of the secrets
   *  socket, and `tunnel-token` on a server from before the tunnel
   *  credential) reads it per request and keeps no copy. */
  private keptBranchQueue: Promise<void> = Promise.resolve();

  private accessToken(): string | undefined {
    const source = this.runnerTokenSource;
    return typeof source === 'function' ? source() : source;
  }

  /** Can a session on this host open a public tunnel (`factiii-expose`)?
   *  True on a paired runner, false on desktop, which has no runner token. */
  get canExpose(): boolean {
    return !!this.accessToken();
  }

  constructor(options: SpaceCoreOptions) {
    this.spaceSlug = options.spaceSlug;
    this.spaceId = options.spaceId ?? null;
    this.emitter = options.emitter;
    this.configProvider = options.configProvider;
    this.runnerTokenSource = options.runnerToken;
    this.tunnelCredential = options.tunnelCredential;
    this.serverUrl = options.serverUrl;
    this.requestSudo = options.requestSudo;
    this.activity = new ActivityTracker(this.emitter);
    this.onGateOpen = options.onGateOpen;
    this.ownerActor = options.ownerActor;
    this.hypervisor = options.hypervisor;
    this.storeTools = options.storeTools;
    this.sessionTargetOf = options.sessionTarget;
    // A window opening releases the jobs queued behind the prompt that opened
    // it, and either edge changes what secretsAuthState reports - so clients
    // refetch on the same signal a prompt change sends.
    this.window.subscribe(() => {
      if (this.window.identity() !== null) {
        this.gate.settleQueued((request) =>
          request.job ? { windowed: true } : null
        );
      }
      this.emitter.emitSecretsAuth({ pending: this.gate.pending() !== null });
    });
    // A session window opening or ending changes the unlock line too.
    this.sessionWindows.subscribe(() => {
      this.emitter.emitSecretsAuth({ pending: this.gate.pending() !== null });
    });
    // A session window is scoped to its session: a revoked token (a run or
    // deploy that ended) ends its windows at once.
    this.gate.onRevoke((token) => this.sessionWindows.drop(token));
    // A row survives the modal being dismissed, so a command blocked on the
    // owner's password is never invisible; the event drives the modal itself.
    this.gate.subscribe(() => this.publishGate(this.gate.pending()));
  }

  /** Tell clients and the server about the request on the gate: this space's
   *  own, or the ops user's (.specs/ops-user.md), whose link calls this on
   *  each change it reports. */
  publishGate(pending: PendingSecretsAuth | null): void {
    if (pending && pending.id !== this.announcedGateId) {
      this.announcedGateId = pending.id;
      this.onGateOpen?.(pending);
    }
    // One row per REQUEST, not per space: when an answer moves the next
    // queued request on screen (a job behind an inbox prompt), the old row
    // is retired and the pending flag drops first, then the new row and
    // the flag arrive. A client that dedups on id or on an unchanged
    // `pending: true` would otherwise never notice a new prompt.
    const shown = this.shownGateId;
    if (shown && shown !== pending?.id) {
      this.activity.clear('secrets-auth', shown);
      this.shownGateId = '';
      if (pending) this.emitter.emitSecretsAuth({ pending: false });
    }
    if (pending) {
      this.activity.set(
        'secrets-auth',
        'awaiting-input',
        'Needs your store password',
        `${pending.origin}: ${pending.command}`,
        pending.id
      );
      this.shownGateId = pending.id;
    }
    this.emitter.emitSecretsAuth({ pending: pending !== null });
  }

  /** The space's authorization gate, and the registry of which sessions may
   *  ask at all (see secrets-gate.ts). Here rather than on the engine because
   *  every session type has a SpaceCore and needs a token minted for it. */
  readonly gate = new SecretsGate();

  /** The space's unlock window (secrets-window.ts): the age key held in memory
   *  for JOB spawns only. Per space, not per runner, so a window opened for
   *  one board's jobs never lets another board's jobs run unasked. */
  readonly window = new UnlockWindow();

  /** The space's session windows (secrets-window.ts SessionWindows): free
   *  commands from ONE session, for the keys approved in one prompt. A tab's
   *  token is never revoked here, so the sweep asks whether it still lives. */
  readonly sessionWindows = new SessionWindows(
    Date.now,
    async (token) => (await this.callerOf(token)) !== null
  );

  private readonly onGateOpen?: (request: PendingSecretsAuth) => void;
  private readonly ownerActor?: () => { userId: string; name: string };
  private readonly hypervisor?: HypervisorHost;
  private readonly storeTools?: AgentStoreCall;

  /** The engine's jobs, for the bridge's job ops (see LocalJobs). */
  localJobs: LocalJobs | null = null;

  /** Set by the engine when this board's store lives with the ops user
   *  (.specs/ops-user.md): `list` answers from there and `run` is refused. */
  ops: { keyNames: () => Promise<SecretsKeyInfo[]> } | null = null;
  /** The board's unattended tier for a free command, set by the engine
   *  (secrets-unattended.ts forSession): a tier secret it names arrives
   *  after its prompt, and its password answer ends a Lock now pause. */
  sessionTier: (() => RunTier) | null = null;

  /** The session behind a bridge token, or a thrown refusal: only a live
   *  session this runner spawned may use the socket. */
  private async bridgeOrigin(token: string): Promise<SecretsCaller> {
    const caller = await this.callerOf(token);
    if (!caller) throw new Error(UNATTRIBUTED);
    return caller;
  }

  /**
   * Who holds a FACTIII_SECRETS_TOKEN, or null when nothing live does. Each
   * session has its own token (.specs/runner-token.md "Runner credential
   * service"):
   * - an agent run or a deploy run: minted for that process and revoked when
   *   it ends (`withRunTokens`, host-run.ts), so the gate knows it;
   * - a terminal tab: minted for its tmux session (exec.ts
   *   tabSecretsToken) and good while that exact session holds it in its own
   *   environment, so a tab survives a runner restart, dies when it is
   *   closed, and a new tab under a closed one's name has its own;
   * - the old space-wide token: only while a tab from before per-session
   *   tokens still carries it (`legacyTokenLive`).
   */
  private async callerOf(token: string): Promise<SecretsCaller | null> {
    if (!token) return null;
    const issued = this.gate.callerFor(token);
    if (issued) return issued;
    const tab = tabOfSecretsToken(this.spaceDir(), token);
    if (tab) {
      return (await tmuxSessionEnvValue(
        this.target(),
        tab,
        SECRETS_TOKEN_ENV
      )) === token
        ? { origin: SESSION_ORIGIN, session: `tab:${tab}` }
        : null;
    }
    return (await this.legacyTokenLive(token))
      ? { origin: SESSION_ORIGIN, session: 'legacy' }
      : null;
  }

  /** The caller behind a tunnel's renewal handle (exec.ts
   *  tunnelRenewToken), or a thrown refusal: only a tunnel that is up with
   *  the handle's nonce renews (frpc.ts tunnelHasNonce). */
  private async renewOrigin(handle: string): Promise<SecretsCaller> {
    const tunnel = tunnelOfRenewToken(this.spaceDir(), handle);
    if (
      !tunnel ||
      !(await tunnelHasNonce(this.target(), tunnel.name, tunnel.nonce))
    ) {
      throw new Error(TUNNEL_GONE);
    }
    return { origin: SESSION_ORIGIN, session: `renew:${tunnel.name}` };
  }

  /** Until when a positive legacy check stands (see legacyTokenLive). */
  private legacyCheckedUntil = 0;

  /**
   * Whether `token` is the old space-wide token AND a tmux session still
   * carries it: a terminal opened before per-session tokens, which keeps the
   * env it was spawned with. Once none does, the file goes, and the token is
   * refused from then on. A positive answer stands for LEGACY_RECHECK_MS, so
   * a busy old tab does not cost a tmux sweep per request.
   */
  private async legacyTokenLive(token: string): Promise<boolean> {
    const legacy = readLegacySpaceSecret(this.spaceDir());
    if (!legacy) return false;
    const a = Buffer.from(token);
    const b = Buffer.from(legacy);
    if (a.length !== b.length || !timingSafeEqual(a, b)) return false;
    if (Date.now() < this.legacyCheckedUntil) return true;
    const targets = new Set([this.target(), this.hostTarget()]);
    for (const target of targets) {
      if (await tmuxSessionEnvHas(target, SECRETS_TOKEN_ENV, legacy)) {
        this.legacyCheckedUntil = Date.now() + LEGACY_RECHECK_MS;
        return true;
      }
    }
    await removeLegacySpaceSecret(this.spaceDir()).catch(() => undefined);
    return false;
  }

  /**
   * A token for one process this space spawns (an agent run), revoked when it
   * exits. `session` is the FACTIII_SESSION it runs for, '' for none.
   */
  issueRunToken(session = ''): string {
    return this.gate.issueToken(
      SESSION_ORIGIN,
      session ? `run:${session}` : 'run'
    );
  }

  /**
   * `target` with a token of its own on every process it spawns with the
   * space's env (FACTIII_SPACE in it: where the space-wide token used to go),
   * unless the caller set one (a deploy run, a tab). Revoked when the process
   * exits, so a run's token is dead once the run is.
   */
  private withRunTokens(target: ExecTarget): ExecTarget {
    const spawn: ExecTarget['spawn'] = async (argv, opts) => {
      const env = opts?.env;
      if (!env || env.FACTIII_SPACE === undefined || env[SECRETS_TOKEN_ENV]) {
        return target.spawn(argv, opts);
      }
      const token = this.issueRunToken(env.FACTIII_SESSION ?? '');
      try {
        const proc = await target.spawn(argv, {
          ...opts,
          env: { ...env, [SECRETS_TOKEN_ENV]: token }
        });
        proc.once('close', () => this.gate.revokeToken(token));
        return proc;
      } catch (err) {
        this.gate.revokeToken(token);
        throw err;
      }
    };
    return {
      ...target,
      spawn,
      fileKeptBranches: (branches) => this.queueKeptBranches(target, branches)
    };
  }

  /** One at a time: an owner's approval can hold a card for minutes, and each
   *  run rereads the ledger, so a branch queued twice gets one card. */
  private queueKeptBranches(target: ExecTarget, branches: string[]): void {
    if (!this.hasBoardMcp() || !this.serverUrl) return;
    const board = {
      upstream: `${this.serverUrl.replace(/\/$/, '')}/mcp/board`,
      accessToken: () => this.accessToken(),
      spaceSlug: this.spaceSlug
    };
    this.keptBranchQueue = this.keptBranchQueue
      .then(() => fileKeptBranchCard(target, board, branches))
      // Not recorded, so the next End or startup tries again.
      .catch(() => undefined);
  }

  /**
   * Whether the board MCP's caller proved the session it names: true for a
   * session token that is the one this space gives that session id
   * (exec.ts sessionToken), false for a caller that sent none (a session or a
   * bridge from before the token, or no session at all). A token that does
   * not match is refused outright: that is a session naming another one.
   */
  private verifySessionClaim(session: string, sessionToken: string): boolean {
    if (!session || !sessionToken) return false;
    if (!isSessionToken(this.spaceDir(), session, sessionToken)) {
      throw new Error(SESSION_MISMATCH);
    }
    return true;
  }

  /** One audit line for a credential a session took over the socket: who
   *  (the owner, every session here is theirs), which session, when (the
   *  log's own `ts`). A failed write is logged, not thrown: the session's
   *  git push or tunnel must not fail on the log. */
  private async auditCredential(
    action: 'tunnel-token' | 'git-credential',
    caller: SecretsCaller
  ): Promise<void> {
    await this.audit
      .append({
        actor: this.ownerActor?.() ?? { userId: '', name: 'Owner' },
        via: 'owner-terminal',
        action,
        job: null,
        keys: [],
        exitCode: null,
        durationMs: null,
        unlockedBy: null,
        detail: caller.session || caller.origin
      })
      .catch((err: unknown) => {
        console.error(
          `[secrets-bridge] audit line for ${action} failed: ${err instanceof Error ? err.message : String(err)}`
        );
      });
  }

  private jobsOrThrow(): LocalJobs {
    if (!this.localJobs) throw new Error('This runner serves no jobs here.');
    return this.localJobs;
  }
  /** The last request handed to onGateOpen, so a re-render of the same
   *  request does not push the approvers twice. */
  private announcedGateId = '';
  /** The request whose activity row is live (see the gate subscriber). */
  private shownGateId = '';

  private auditLog: AuditLog | null = null;

  /** The space's append-only audit log (audit.ts). Lazy: spaceDir() creates
   *  the tree, which the constructor must not. */
  get audit(): AuditLog {
    this.auditLog ??= new AuditLog(this.spaceDir());
    return this.auditLog;
  }

  /** The live deploy run's log sink, so a command it authorizes still lands on
   *  the release timeline now that the bridge is not the run's own. Set by the
   *  engine for the length of a run. */
  deployLog: ((entry: { type: string; content: string }) => void) | null = null;

  private secretsBridge: SecretsBridge | null = null;
  private bridgeStarting: Promise<void> | null = null;

  /** Serve `factiii-secrets` for this space, once. Lazy rather than
   *  constructor-time: the socket lives under `state`, which does not exist
   *  until the workspace is provisioned. Provisioning and reattach both call
   *  it, so the socket is up before anything can reach for it. */
  async ensureSecretsBridge(): Promise<void> {
    if (this.secretsBridge) return;
    this.bridgeStarting ??= this.startSecretsBridgeOnce().finally(() => {
      this.bridgeStarting = null;
    });
    return this.bridgeStarting;
  }

  private async startSecretsBridgeOnce(): Promise<void> {
    const spaceDir = this.spaceDir();
    // The host may have created secrets/ with the default mode; tighten it
    // before anything can be stored there.
    await ensureSecretsDir(spaceDir).catch(() => undefined);
    // Before per-board keys, one key in the runner dir opened every board. A
    // board with secrets stored gets its own copy, once, so its password keeps
    // working (host-secrets.ts adoptRunnerKey).
    await adoptRunnerKey(path.dirname(spaceDir), spaceDir).catch(
      () => undefined
    );
    // No space token to adopt any more: each session carries its own
    // (callerOf), and a terminal from before that still works while it lives
    // (legacyTokenLive).
    this.secretsBridge = await startSecretsBridge({
      spaceDir,
      handlers: {
        run: async ({ command, cwd, keys, files, token, status }) => {
          // Identity first: a request with no token this runner issued never
          // becomes a prompt, because an unattributable password ask is
          // indistinguishable from a real one.
          const caller = await this.callerOf(token);
          const origin = caller?.origin;
          if (!caller || !origin) {
            // status() only: stdout carries the COMMAND's output and nothing
            // else, so a caller doing `x=$(factiii-secrets run ...)` must not
            // capture our refusal. 3 is the CLI's "nothing ran".
            status(UNATTRIBUTED);
            return { code: 3, output: '' };
          }
          // The store is the ops user's: a free command would run there with
          // all of it in reach. Same "nothing ran" as a refusal above.
          if (this.ops) {
            status(OPS_FREE_COMMAND_REFUSED);
            return { code: 3, output: '' };
          }
          return authorizeAndRun({
            configDir: spaceKeyDir(spaceDir),
            spaceDir,
            // A step legitimately cds into subdirectories, so the caller's own
            // cwd is right - but only inside the space. Anywhere else is a
            // confused caller, and the workspace is the safe reading.
            cwd: containedCwd(cwd, spaceDir) ?? this.target().paths.workspace,
            command,
            githubToken: this.readConfig().githubToken || undefined,
            keys,
            files,
            origin,
            gate: this.gate,
            // Read only for jobs; a free command never rides it.
            window: this.window,
            // Never unattended: a free command prompts as ever.
            tier: this.sessionTier?.(),
            // A free command's own window: this session, these keys.
            sessionWindows: this.sessionWindows,
            sessionToken: token,
            session: caller.session || caller.origin,
            audit: this.audit,
            // Every session here is the owner's; the line names the owner.
            auditActor: this.ownerActor?.(),
            via: 'owner-terminal',
            // A deploy-origin command belongs on the release timeline; every
            // other origin has no log of its own and reads the CLI's stderr.
            sendLog: this.deployLog ?? undefined
          });
        },
        list: () => (this.ops ? this.ops.keyNames() : this.secretsKeyInfo()),
        // Is this token a live session's? For the dev VM's narrow path
        // (apps/runner/src/devVm/narrowPath.ts), which checks before it
        // serves an op of its own. Answers nothing but yes or a refusal.
        whoami: async (token) => {
          await this.bridgeOrigin(token);
        },
        // `factiii-expose` asks for a tunnel credential at the moment it
        // opens a tunnel: frps checks it (routers/frpAuth.ts on the server).
        // A frp-only one the server mints, not the access token, unless the
        // server predates it. Only a live session of this runner gets it, it
        // is not kept here, and the op does nothing else. Desktop has no
        // runner token and so no tunnels.
        //
        // A tunnel's keeper renews with the handle it was given at open
        // (`renew`), not a session token: the session that opened it (a
        // Ports-panel shell, an agent run) may be gone, and the tunnel must
        // not die with it. The handle is good while that tunnel is up with
        // its nonce, and for this op only.
        tunnelToken: async (token, ask) => {
          const caller = ask.renew
            ? await this.renewOrigin(ask.renew)
            : await this.bridgeOrigin(token);
          const access = this.accessToken();
          if (!access) throw new Error(NO_TUNNELS);
          const credential = await (this.tunnelCredential
            ? this.tunnelCredential()
            : access);
          // Who took one, which session, when (finding 3). Only once it
          // was handed out; never the credential itself. A renewal's line
          // names the tunnel (`renew:<name>`).
          await this.auditCredential('tunnel-token', caller);
          const name = !ask.renew && ask.tunnel;
          if (name && TUNNEL_NAME.test(name)) {
            return {
              token: credential,
              renew: tunnelRenewToken(this.spaceDir(), name, newTunnelNonce())
            };
          }
          return { token: credential };
        },
        // git's credential helper in a session (`factiii-secrets
        // git-credential`, set in the primary clone's config): the board's
        // GitHub token as it is now. Only a session this runner spawned, and
        // nothing once GitHub is disconnected, so git fails at once
        // everywhere. Read per request, never kept here.
        gitCredential: async (token) => {
          const caller = await this.bridgeOrigin(token);
          const github = this.readConfig().githubToken;
          if (!github) throw this.notConnectedError(NO_GITHUB);
          await this.auditCredential('git-credential', caller);
          return github;
        },
        // The board's tools for one agent (`factiii-board-mcp`, the plugin's
        // stdio MCP server). Only a session this runner spawned, and only on
        // a paired runner: both refusals come before any call to the server.
        // The relay reads the access token for each message it forwards.
        boardMcp: async (token, channel, session, sessionToken, pane) => {
          await this.bridgeOrigin(token);
          // Which session is asking: proven by its FACTIII_SESSION_TOKEN, or
          // only claimed by a session from before the token (none sent).
          const verified = this.verifySessionClaim(session, sessionToken);
          if (!this.hasBoardMcp() || !this.serverUrl) {
            throw new Error(NO_BOARD_MCP);
          }
          const upstream = `${this.serverUrl.replace(/\/$/, '')}/mcp/board`;
          const open = (ch: BoardMcpChannel) =>
            openBoardMcpRelay({
              upstream,
              accessToken: () => this.accessToken(),
              channel: ch,
              // A claimed but unproven session is not named: the server
              // would let it spend its routine's Trons on X.
              session: verified ? session : undefined
            });
          // The session tools, where the engine has sessions to link, and
          // the hypervisor's where the runner lends its boards.
          const links = this.sessionLinks;
          const hypervisor = this.hypervisor
            ? { host: this.hypervisor, slug: this.spaceSlug }
            : null;
          const store = this.storeTools
            ? { call: this.storeTools, slug: this.spaceSlug }
            : null;
          return links
            ? withSessionCardTools({
                open,
                channel,
                session,
                verified,
                pane,
                links,
                hypervisor,
                store
              })
            : open(channel);
        },
        // A session on this runner is the owner's: it was spawned on the
        // owner's machine, from the owner's board. It still goes through
        // jobsCall, so the job rules - allowlist, param env, the gate and its
        // window - are the same as for a call relayed by the server.
        jobs: {
          list: async (token) => {
            await this.bridgeOrigin(token);
            return this.jobsOrThrow().list();
          },
          call: async (token, job, params) => {
            const { origin } = await this.bridgeOrigin(token);
            const actor = this.ownerActor?.() ?? { userId: '', name: 'Owner' };
            return this.jobsOrThrow().call(job, params, actor, origin);
          },
          status: async (token, callId, afterSeq) => {
            await this.bridgeOrigin(token);
            return this.jobsOrThrow().status(callId, afterSeq);
          },
          cancel: async (token, callId) => {
            await this.bridgeOrigin(token);
            const actor = this.ownerActor?.() ?? { userId: '', name: 'Owner' };
            return this.jobsOrThrow().cancel(callId, actor);
          }
        }
      }
    });
  }

  /** Key NAMES, status and purpose, no password. The contract declares its
   *  keys in public on the default branch, sops leaves names in cleartext, and
   *  the meta sidecar holds only descriptions - so this reveals nothing the
   *  repo and the files do not already say. */
  private async secretsKeyInfo(): Promise<SecretsKeyInfo[]> {
    const stored = new Set(await storedSecretKeys(this.spaceDir()));
    const meta = await readSecretMeta(this.spaceDir());
    const config = this.readConfig();
    // Best effort: a space with no repo or token still has a store worth
    // listing, it just cannot say which keys the contract asked for.
    const variables = await (hasGithubApi(config)
      ? checkDeployStatus({
          spaceDir: this.spaceDir(),
          repoUrl: config.repoUrl,
          mainBranch: config.mainBranch,
          githubToken: config.githubToken
        })
          .then((status) => status.variables)
          .catch(() => [])
      : []);
    const declared = new Map(
      variables.filter((v) => v.kind !== 'file').map((v) => [v.key, v])
    );
    const keys: SecretsKeyInfo[] = [...new Set([...declared.keys(), ...stored])]
      .sort()
      .map((key) => ({
        key,
        stored: stored.has(key),
        declared: declared.has(key),
        ...describeSecret(meta[key], declared.get(key))
      }));
    // File secrets (sops blobs) by name, asked for with `--file`: those the
    // store holds plus those the contract declares as `kind: "file"`.
    const declaredFiles = new Map(
      variables.filter((v) => v.kind === 'file').map((v) => [v.key, v])
    );
    const storedFiles = new Set(await storedSecretFiles(this.spaceDir()));
    const files = [...new Set([...declaredFiles.keys(), ...storedFiles])]
      .sort()
      .map(
        (key): SecretsKeyInfo => ({
          key,
          stored: storedFiles.has(key),
          declared: declaredFiles.has(key),
          kind: 'file',
          ...describeSecret(meta[key], declaredFiles.get(key))
        })
      );
    // A declared key the store lacks, beside an undeclared one it holds under
    // a similar name, is likely one credential under the wrong name. Env keys
    // pair with env keys, files with files.
    const withStoredAs = (rows: SecretsKeyInfo[]) => {
      const storedAs = likelyStoredAs(rows);
      return rows.map((r) =>
        storedAs[r.key] ? { ...r, storedAs: storedAs[r.key] } : r
      );
    };
    return [...withStoredAs(keys), ...withStoredAs(files)];
  }

  readConfig(): CardAIConfig {
    return this.configProvider.readConfig(this.spaceSlug);
  }

  /** The error for a path that needs the repository or its token and found
   *  none. Stored settings the host cannot read look exactly like that, so the
   *  host's own reason (locked, no keychain) wins over `fallback`. */
  notConnectedError(fallback: string): Error {
    return new Error(
      this.configProvider.configProblem?.(this.spaceSlug) ?? fallback
    );
  }

  /** How this space runs commands: its sessions' target, which is the host's
   *  own unless the runner moved sessions into the dev VM (sessionTarget).
   *  Memoized: the VM's wraps the host's, and both keep state. */
  target(): ExecTarget {
    this.sessionExecTarget ??= this.sessionTargetOf
      ? this.withRunTokens(this.sessionTargetOf(this.hostTarget()))
      : this.hostTarget();
    return this.sessionExecTarget;
  }

  /** How this space runs commands ON THIS HOST, whatever target() is: for
   *  what never moves into the dev VM (sign-ins, the simulator). Memoized:
   *  spaceDir() creates the tree on each call and this is reached for dozens
   *  of times per run. */
  hostTarget(): ExecTarget {
    // The codex MCP entry stores the env var NAME, so the token has to be in
    // the environment at run time: each spawn gets its own (withRunTokens),
    // each tab its own (terminal.ts sessionEnv). Every var here must resolve the same on
    // every call: a spawn freezes what it is handed, and a tmux session keeps
    // it for as long as the tab lives, so a var that is merely LATE is one that
    // terminal never gets.
    this.execTarget ??= this.withRunTokens(
      hostTarget(
        this.spaceDir(),
        () => {
          const env: Record<string, string> = {};
          // The one check that answers "am I inside a runner, and for which
          // board": the plugin's SessionStart hook (bin/session-context.sh)
          // prints the workspace facts only when this is set, and names it.
          env.FACTIII_SPACE = this.spaceSlug;
          // The board's id, which a rename does not change. A terminal keeps the
          // env it started with, so after a rename FACTIII_SPACE is the old slug;
          // the CLI and the plugin's programs look this id up in the runner's
          // spaces.json for the slug and the name the board has now
          // (apps/runner/src/boardRegistry.ts). Absent on a host that never
          // learned the id.
          if (this.spaceId) env.FACTIII_SPACE_ID = String(this.spaceId);
          // Where the secrets socket is, for both things a session reaches over
          // it: `factiii-secrets` and the board MCP (`factiii-board-mcp`). Both
          // programs can also find it from inside the space tree, but an agent
          // started somewhere else could not. The session's credential for it
          // (FACTIII_SECRETS_TOKEN) is not here: this env is the space's, and
          // each session gets a token of its own on top of it (withRunTokens,
          // and terminal.ts sessionEnv for a tab). Never the runner's access
          // token.
          env.FACTIII_SECRETS_SOCK = secretsSocketPath(this.spaceDir());
          return env;
          // The token for the runner's own git calls to origin, read per call so
          // a reconnect is used at once. Not in the env above: no session gets it.
        },
        () => this.readConfig().githubToken || ''
      )
    );
    return this.execTarget;
  }

  /** Does this host offer the board's tools? They are on api.factiii.com and
   *  take the runner's access token, so: a paired runner, not desktop. */
  private hasBoardMcp(): boolean {
    return this.runnerTokenSource !== undefined && !!this.serverUrl;
  }

  isReady(): boolean {
    return this.ready;
  }

  // ── Config ──

  /** The CLI agent this space runs (per-space config, default claude). */
  agentProvider(): AgentProvider {
    return resolveProvider(
      this.configProvider.readConfig(this.spaceSlug).provider
    );
  }

  /** How much Claude, Codex and Grok may do in this space's sessions
   *  (codex-permissions.ts; per-space config, default standard). */
  codexAccess(): CodexAccess {
    return resolveCodexAccess(
      this.configProvider.readConfig(this.spaceSlug).codexAccess
    );
  }

  /** The space's persisted creds for one provider, read from its state dir. */
  private async probeLoggedIn(provider: AgentProvider): Promise<boolean> {
    // The host's: sign-ins live on this host (the dev VM's sessions are
    // handed tokens, .specs/dev-vm.md), so a board's signed-in state is here.
    return cliSigninWatch.signedIn(this.hostTarget(), provider);
  }

  async getConfig(): Promise<{
    repoUrl: string;
    mainBranch: string;
    gitName: string;
    gitEmail: string;
    provider: AgentProvider;
    codexAccess: CodexAccess;
    claudeLoggedIn: boolean;
    codexLoggedIn: boolean;
    grokLoggedIn: boolean;
    hasGithubToken: boolean;
    githubTokenHint: string;
    tokensEncrypted: boolean;
    secureStore?: SecureStoreStatus;
    gitConnectionId?: string;
    gitConnections?: GitConnectionChoice[];
    terminalDefault: TerminalDefault;
    terminalCommand: string;
    publicRepo: boolean;
    repos?: ExtraRepo[];
  }> {
    const config = this.configProvider.readConfig(this.spaceSlug);
    return {
      ...(config.repos?.length ? { repos: config.repos } : {}),
      // Which runner Git connection (absent on a board not moved yet), the
      // ones it may pick from, and what its new terminals start.
      gitConnectionId: config.gitConnectionId,
      gitConnections: this.configProvider.gitConnectionChoices?.(),
      terminalDefault: resolveTerminalDefault(config.terminalDefault),
      terminalCommand: config.terminalCommand ?? '',
      publicRepo: Boolean(config.publicRepo),
      repoUrl: config.repoUrl,
      mainBranch: config.mainBranch,
      gitName: config.gitName,
      gitEmail: config.gitEmail,
      provider: resolveProvider(config.provider),
      codexAccess: resolveCodexAccess(config.codexAccess),
      claudeLoggedIn: await this.probeLoggedIn('claude'),
      codexLoggedIn: await this.probeLoggedIn('codex'),
      grokLoggedIn: await this.probeLoggedIn('grok'),
      hasGithubToken: Boolean(config.githubToken),
      githubTokenHint: config.githubToken
        ? `····${config.githubToken.slice(-4)}`
        : '',
      // Absent implementation means no at-rest encryption, not an unknown -
      // the UI must never imply protection this host doesn't provide.
      tokensEncrypted: this.configProvider.tokensEncrypted?.() ?? false,
      // Carries WHY the store isn't usable plus the remedy, so the settings
      // panel can act on it rather than just flag a colour.
      secureStore: this.configProvider.secureStore?.()
    };
  }

  setConfig(partial: {
    repoUrl?: string;
    mainBranch?: string;
    gitName?: string;
    gitEmail?: string;
    githubToken?: string;
    provider?: AgentProvider;
    codexAccess?: CodexAccess;
    gitConnectionId?: string;
    terminalDefault?: TerminalDefault;
    terminalCommand?: string;
    publicRepo?: boolean;
  }): { success: boolean } {
    const existing = this.configProvider.readConfig(this.spaceSlug);
    if (
      partial.gitConnectionId &&
      this.configProvider.gitConnectionToken?.(partial.gitConnectionId) == null
    ) {
      throw new Error('That Git connection is not on this runner.');
    }
    const updated: CardAIConfig = {
      repoUrl: partial.repoUrl ?? existing.repoUrl,
      mainBranch: partial.mainBranch ?? existing.mainBranch,
      gitName: partial.gitName ?? existing.gitName,
      gitEmail: partial.gitEmail ?? existing.gitEmail,
      githubToken:
        partial.githubToken?.replace(/\s/g, '') || existing.githubToken,
      provider: partial.provider ?? existing.provider,
      codexAccess:
        partial.codexAccess !== undefined
          ? resolveCodexAccess(partial.codexAccess)
          : existing.codexAccess,
      // A pick replaces the board's identity with the connection's: the
      // provider's readConfig fills both from it.
      gitConnectionId: partial.gitConnectionId ?? existing.gitConnectionId,
      terminalDefault:
        partial.terminalDefault !== undefined
          ? resolveTerminalDefault(partial.terminalDefault)
          : existing.terminalDefault,
      terminalCommand:
        partial.terminalCommand !== undefined
          ? cleanTerminalCommand(partial.terminalCommand)
          : existing.terminalCommand,
      // Picking an account or a token makes the repo a signed-in one again.
      publicRepo:
        partial.publicRepo ??
        (partial.gitConnectionId || partial.githubToken
          ? false
          : existing.publicRepo),
      // Never in a save: repoAdd and repoRemove change it. Without this, a
      // save from any client would drop the extra repos.
      repos: existing.repos
    };
    this.configProvider.writeConfig(this.spaceSlug, updated);
    // A different repo invalidates the clone and every worktree under it, and
    // only the full provision path wipes those (see repoChanged). A rotated
    // token or new branch needs just the git lane, which the key handles.
    if (
      existing.repoUrl &&
      updated.repoUrl &&
      repoIdentity(existing.repoUrl) !== repoIdentity(updated.repoUrl)
    ) {
      this.ready = false;
    }
    return { success: true };
  }

  spaceDir(): string {
    return this.configProvider.spaceDir(this.spaceSlug);
  }

  /** A runner Git connection's token, for its repo picker; null when the
   *  host has no such connection (or no root connections at all). */
  gitConnectionToken(id: string): string | null {
    return this.configProvider.gitConnectionToken?.(id) ?? null;
  }

  /** Disconnect this board from GitHub. A board on a runner Git connection
   *  lets go of it ('' is none) and the connection stays for the others;
   *  its token is the runner's to remove (Status > Git). */
  clearToken(key: 'githubToken'): { success: boolean } {
    const existing = this.configProvider.readConfig(this.spaceSlug);
    existing[key] = '';
    if (existing.gitConnectionId !== undefined) existing.gitConnectionId = '';
    this.configProvider.writeConfig(this.spaceSlug, existing);
    return { success: true };
  }

  // ── Repos (.specs/multi-repo-boards.md) ──

  /** The board's repos: the main one first (id ''), then the extra ones. */
  boardRepos(config = this.readConfig()): ExtraRepo[] {
    return [
      {
        id: '',
        repoUrl: config.repoUrl,
        mainBranch: config.mainBranch || 'main',
        publicRepo: config.publicRepo
      },
      ...(config.repos ?? [])
    ];
  }

  /** The repos a session can work in: the main one when it is usable, and
   *  every usable extra one. */
  private usableRepos(config = this.readConfig()): ExtraRepo[] {
    if (!hasRepo(config)) return [];
    return this.boardRepos(config).filter(
      (r) => !r.id || extraRepoUsable(config, r)
    );
  }

  /** A repo by its id, name, `owner/name` or URL. Empty: the main repo. */
  resolveRepo(ref?: string): ExtraRepo {
    const repos = this.boardRepos();
    const want = (ref ?? '').trim();
    if (!want) return repos[0]!;
    const key = repoIdentity(want);
    const found =
      repos.find((r) => r.id && r.id === want) ??
      repos.find((r) => {
        const id = repoIdentity(r.repoUrl);
        return id === key || id.endsWith(`/${key}`);
      });
    if (found) return found;
    throw new Error(
      `This board has no repository "${want}". Its repositories: ${repos.map((r) => repoName(r.repoUrl)).join(', ')}.`
    );
  }

  /** Each extra repo's target: the board's, with `repo` and `worktrees`
   *  under `repos/<id>`. Kept once made. */
  private repoTargets = new Map<string, ExecTarget>();
  /** Why an extra repo's clone failed on the last git lane, by id. */
  private repoErrors: Record<string, string> = {};

  /** The target of one of the board's repos ('' is the main one). The git
   *  helpers work on `paths.repo` and `paths.worktrees`, so this is all an
   *  extra repo needs. */
  repoTarget(id: string): ExecTarget {
    if (!id) return this.target();
    let target = this.repoTargets.get(id);
    if (!target) {
      const base = this.target();
      const own: ExecTarget = {
        ...base,
        paths: repoPaths(base.paths, id),
        // Its own clone: the main target's hook would look the branches up
        // in the main clone and skip them.
        fileKeptBranches: (branches) => this.queueKeptBranches(own, branches)
      };
      target = own;
      this.repoTargets.set(id, target);
    }
    return target;
  }

  /** The target of the repo whose folder holds `p`; the main repo's for
   *  anything else (the workspace, a Chat session, ''). */
  targetForPath(p: string): ExecTarget {
    return this.repoTarget(this.repoIdOfPath(p));
  }

  /** The repo whose folder holds `p`, else the main one. */
  repoForPath(p: string): ExtraRepo {
    const id = this.repoIdOfPath(p);
    return this.boardRepos().find((r) => r.id === id) ?? this.boardRepos()[0]!;
  }

  private repoIdOfPath(p: string): string {
    const base = `${this.target().paths.repos}/`;
    return p.startsWith(base) ? (p.slice(base.length).split('/')[0] ?? '') : '';
  }

  /** Why an extra repo is not usable yet: its clone failed, or a dev VM
   *  started before the repos folder cannot see it. Throws that sentence. */
  assertRepoReady(id: string): void {
    const error = id ? this.repoErrors[id] : undefined;
    if (error) {
      throw new Error(
        `The repository ${repoName(this.resolveRepo(id).repoUrl)} could not be cloned: ${error}`
      );
    }
  }

  /** A worktree that could not be made in an extra repo. In the dev VM that
   *  is most likely a VM started before the repos folder was mounted. */
  extraRepoWorktreeError(err: unknown): Error {
    const message = err instanceof Error ? err.message : String(err);
    return new Error(
      this.sessionTargetOf
        ? `${message} The dev VM may not see this board's extra repos yet: run "factiii-runner dev-vm mounts" and restart it.`
        : message
    );
  }

  /** Add a repo beside the main one, or change the branch of one already
   *  added. Cloned by the next git lane (its key changes). */
  addRepo(add: {
    repoUrl: string;
    mainBranch?: string;
    publicRepo?: boolean;
  }): ExtraRepo {
    const config = this.readConfig();
    if (!hasRepo(config)) {
      throw new Error('Pick the board’s main repository first.');
    }
    const key = repoIdentity(add.repoUrl);
    if (!/^[^/]+\/[^/]+\/[^/]+$/.test(key)) {
      throw new Error(
        'Enter a repository URL like https://github.com/owner/name.'
      );
    }
    if (key === repoIdentity(config.repoUrl)) {
      throw new Error('That is already the board’s main repository.');
    }
    const repos = config.repos ?? [];
    const same = repos.find((r) => repoIdentity(r.repoUrl) === key);
    const repo: ExtraRepo = same
      ? { ...same, mainBranch: add.mainBranch || same.mainBranch }
      : {
          id: repoFolderId(add.repoUrl, [
            repoIdentity(config.repoUrl).split('/').pop() ?? '',
            ...repos.map((r) => r.id)
          ]),
          repoUrl: add.repoUrl,
          mainBranch: add.mainBranch || 'main',
          ...(add.publicRepo ? { publicRepo: true } : {})
        };
    this.configProvider.writeConfig(this.spaceSlug, {
      ...config,
      repos: same ? repos.map((r) => (r === same ? repo : r)) : [...repos, repo]
    });
    return repo;
  }

  /** Remove an extra repo and its folder. `running`: the sessions working in
   *  it, which refuse the remove. Without `confirm`, branches holding commits
   *  no remote has are answered first. */
  async removeRepo(
    id: string,
    confirm: boolean,
    running: string[]
  ): Promise<{ removed: boolean; running: string[]; unpushed: string[] }> {
    const config = this.readConfig();
    const repos = config.repos ?? [];
    if (!id || !repos.some((r) => r.id === id)) {
      throw new Error('That repository is not on this board.');
    }
    if (running.length) return { removed: false, running, unpushed: [] };
    const target = this.repoTarget(id);
    if (!confirm) {
      const branches = (
        await gitInDir(
          target,
          target.paths.repo,
          'for-each-ref',
          '--format=%(refname:short)',
          'refs/heads/'
        ).catch(() => '')
      )
        .split('\n')
        .filter(Boolean);
      const unpushed: string[] = [];
      for (const branch of branches) {
        if (await hasUnpublishedCommits(target, branch)) unpushed.push(branch);
      }
      if (unpushed.length) return { removed: false, running: [], unpushed };
    }
    // The config first: a folder that outlives it is only disk, while a repo
    // in the config with no folder would be cloned again.
    this.configProvider.writeConfig(this.spaceSlug, {
      ...config,
      repos: repos.filter((r) => r.id !== id)
    });
    this.repoTargets.delete(id);
    delete this.repoErrors[id];
    await target.run(['rm', '-rf', `${target.paths.repos}/${id}`]);
    return { removed: true, running: [], unpushed: [] };
  }

  // ── Workspace ──

  setupStatus(): { phase: 'idle' | 'running' | 'ready' } {
    if (this.ready) return { phase: 'ready' };
    if (this.setupPromise) return { phase: 'running' };
    return { phase: 'idle' };
  }

  // ── Persistent per-space workspace: clone, worktrees, card state ──
  // Just a directory, so a restart needs no reattach.

  /** The board's sessions, for the board MCP's session tools: set by the
   *  engine, which holds them. */
  sessionLinks: SessionLinks | null = null;

  private execTarget: ExecTarget | null = null;
  private sessionExecTarget: ExecTarget | null = null;
  private readonly sessionTargetOf?: (host: ExecTarget) => ExecTarget;
  private ready = false;
  private setupPromise: Promise<void> | null = null;
  /** In-flight git lane, so concurrent callers share one run. The fast path
   *  below is not covered by `setupPromise`, and it now provisions git on a
   *  stale key, so two calls that land together (a card start next to the
   *  branch picker) would otherwise fetch into the same clone at once and
   *  fail on git's ref lock. */
  private gitLanePromise: Promise<void> | null = null;
  /** The repo config the primary clone was last provisioned for; null while the
   *  git lane has not completed. `ready` alone never proves a clone exists: the
   *  lane is a no-op on an unconfigured space, so a space that went ready before
   *  its repo was connected would otherwise keep reporting ready with no clone
   *  on disk, and every addWorktree would fail on the missing repo directory. */
  private gitLaneKey: string | null = null;

  /** Identity of the repo config the git lane provisions from, or null when the
   *  space is not git-backed. Any change - a first connect, a rotated token, a
   *  new base branch - yields a new key and so re-runs the lane. */
  private gitLaneKeyFor(config: CardAIConfig): string | null {
    if (!hasRepo(config)) return null;
    return JSON.stringify([
      config.repoUrl,
      config.mainBranch,
      config.githubToken,
      ...(config.repos?.length ? [config.repos] : [])
    ]);
  }

  /** Whether the primary clone still matches the configured repo. A different
   *  repo means the clone and every worktree belong to the wrong project. */
  private async repoChanged(): Promise<boolean> {
    const config = this.configProvider.readConfig(this.spaceSlug);
    if (!hasRepo(config)) return false;
    return this.cloneHoldsOther(this.target(), config.repoUrl);
  }

  /** Whether the clone at `target.paths.repo` is of a repo other than
   *  `repoUrl`. */
  private async cloneHoldsOther(
    target: ExecTarget,
    repoUrl: string
  ): Promise<boolean> {
    try {
      // By repo identity, so a token rotation isn't read as a repo change. A
      // missing clone isn't a mismatch; ensurePrimaryClone handles it.
      const origin = (
        await target.sh(
          `git -C ${target.paths.repo} remote get-url origin 2>/dev/null || true`
        )
      ).trim();
      return !!origin && repoIdentity(origin) !== repoIdentity(repoUrl);
    } catch {
      // no clone / git error: not a mismatch, ensurePrimaryClone handles it.
      return false;
    }
  }

  /** Provision the workspace: tree, card state, fresh clone. Idempotent; even the
   *  fast path refreshes, so a new card branches off current origin. */
  async ensureSpaceWorkspace(
    onStatus?: (msg: string) => void,
    /** Refetch origin so a new card branches off current HEAD. Only the paths
     *  that start work need this; Ask and settings reads do not. */
    refreshGit = false
  ): Promise<void> {
    const status = (msg: string) => {
      onStatus?.(msg);
      this.emitter.emitSetupStatus(msg);
      // Streamed toolchain output is far too noisy for a panel row; only the
      // step labels become the activity's detail line.
      if (msg && !msg.startsWith(SETUP_LOG_PREFIX)) {
        this.activity.set('setup', 'working', 'Setting up space', msg);
      }
    };
    if (this.setupPromise) return this.setupPromise;
    // Provisioning is idempotent but not free: toolchain probes, a git fetch
    // and four MCP registrations per call. Once up, only a git refresh matters.
    if (this.ready) {
      // A stale key means the clone this config needs is not on disk yet: the
      // space reached ready before its repo was connected, or the token has
      // rotated since. That has to re-run whether or not the caller asked for a
      // refresh, or the next addWorktree dies on a missing repo directory.
      const gitLaneStale =
        this.gitLaneKey !==
        this.gitLaneKeyFor(this.configProvider.readConfig(this.spaceSlug));
      if (refreshGit || gitLaneStale) {
        // The fast path emits step labels too, so it opens an activity row —
        // and its `finally` below never runs. Without clearing it here, every
        // card start would leave a "Setting up space" row up forever.
        try {
          await this.runGitLane(status);
          this.activity.clear('setup');
        } catch (err) {
          this.activity.set(
            'setup',
            'error',
            'Setup failed',
            err instanceof Error ? err.message : String(err)
          );
          throw err;
        }
      }
      return;
    }

    this.setupPromise = (async () => {
      try {
        const target = this.target();

        if (await this.repoChanged()) {
          status('Applying configuration change…');
          // The clone and every worktree belong to the old repo. Moved into
          // a dated folder in backups/, never deleted: a worktree can hold a
          // running session, uncommitted changes or unpushed commits.
          const { repo, worktrees, backups } = target.paths;
          const aside = `${backups}/repo-switch-${new Date().toISOString().replace(/[:.]/g, '-')}`;
          await target.sh(
            `mkdir -p ${aside} && mv ${repo} ${aside}/ && { [ ! -e ${worktrees} ] || mv ${worktrees} ${aside}/; }`
          );
        }

        // Before provisioning: a missing tmux or git otherwise surfaces far
        // later as an opaque "command not found".
        status('Setting up environment…');
        // The basics, plus this board's provider CLI when it is not Claude.
        const provider = this.readConfig().provider;
        await ensureToolchain(
          target,
          (line) => status(`${SETUP_LOG_PREFIX}${line}`),
          this.requestSudo,
          provider && provider !== 'claude' ? [provider] : []
        );

        status('Preparing workspace…');
        const { paths } = target;
        await target.sh(
          `mkdir -p ${paths.root} ${paths.worktrees} ${paths.repos} ${paths.state} ${paths.backups} ${paths.builds} ${paths.bin} ${paths.scratchpad}`
        );
        await allocateSpacePorts(this.spaceDir());
        // Before any lane can spawn a session: the socket has to exist by the
        // time something in one reaches for `factiii-secrets`.
        await this.ensureSecretsBridge().catch(() => undefined);
        // Redis is an extra (live agent status): up where it is installed,
        // and first, so the store can copy in what a runner from before kept
        // there.
        await ensureRedis(target).catch(() => {});
        await ensureStateStore(target);
        await Promise.all([
          this.runGitLane(status),
          this.provisionMcpLane(),
          this.provisionPluginLane(),
          this.provisionBinLane(),
          this.provisionSecretsRuleLane(),
          // Covers a host signed in outside the one-click button, which would
          // otherwise meet the wizard the first time it opens a terminal.
          markOnboardingComplete(target).catch(() => {})
        ]);
        await this.restoreTerminals();
        await this.applyTerminalConfig();
        status('');
        this.ready = true;
      } catch (err) {
        // Setup can fail for minutes-old reasons (no disk, bad token). Leave
        // the row up with the reason rather than retiring it silently.
        this.activity.set(
          'setup',
          'error',
          'Setup failed',
          err instanceof Error ? err.message : String(err)
        );
        throw err;
      } finally {
        this.setupPromise = null;
        if (this.ready) this.activity.clear('setup');
      }
    })();
    return this.setupPromise;
  }

  /** provisionGitLane, deduped: a caller arriving mid-run joins that run
   *  instead of starting a second one against the same clone. */
  private runGitLane(status: (msg: string) => void): Promise<void> {
    if (this.gitLanePromise) return this.gitLanePromise;
    const run = this.provisionGitLane(status);
    this.gitLanePromise = run;
    void run
      .catch(() => undefined)
      .finally(() => {
        if (this.gitLanePromise === run) this.gitLanePromise = null;
      });
    return run;
  }

  // Ensure the primary clone is present and fresh (clone or fetch), with a
  // plain origin and the session credential helper. No-op if unconfigured.
  private async provisionGitLane(status: (msg: string) => void): Promise<void> {
    const config = this.configProvider.readConfig(this.spaceSlug);
    const key = this.gitLaneKeyFor(config);
    if (!key) {
      // Not git-backed. Leave the lane unrecorded rather than let this no-op
      // count as provisioned, so connecting a repo later re-runs it.
      this.gitLaneKey = null;
      return;
    }
    status('Updating repository…');
    const target = this.target();
    await ensurePrimaryClone(
      target,
      buildCloneUrl(config.repoUrl),
      config.mainBranch || 'main'
    );
    // Sessions push through the runner (`factiii-secrets git-credential`).
    // Only where the helper is shipped: the runner package and the desktop
    // app both carry the plugin; a source checkout without it keeps the
    // owner's own git credentials.
    if (pluginRoot()) {
      await setSessionCredentialHelper(
        target,
        path.join(target.paths.bin, SECRETS_BIN)
      );
    }
    await setGitIdentity(
      target,
      config.gitName,
      config.gitEmail,
      target.paths.repo
    );
    // The extra repos, the same way. Best effort: one that fails is kept as
    // its own error (assertRepoReady) and never fails the board's setup.
    const repoErrors: Record<string, string> = {};
    for (const repo of this.usableRepos(config)) {
      if (!repo.id) continue;
      const own = this.repoTarget(repo.id);
      try {
        // A folder holding another repo (an id reused after a remove).
        if (await this.cloneHoldsOther(own, repo.repoUrl)) {
          await own.run(['rm', '-rf', own.paths.repo, own.paths.worktrees]);
        }
        await ensurePrimaryClone(
          own,
          buildCloneUrl(repo.repoUrl),
          repo.mainBranch || 'main'
        );
        if (pluginRoot()) {
          await setSessionCredentialHelper(
            own,
            path.join(own.paths.bin, SECRETS_BIN)
          );
        }
        await setGitIdentity(
          own,
          config.gitName,
          config.gitEmail,
          own.paths.repo
        );
      } catch (err) {
        repoErrors[repo.id] = err instanceof Error ? err.message : String(err);
      }
    }
    this.repoErrors = repoErrors;
    // Only now: a throw above must leave the lane stale so the next call retries.
    this.gitLaneKey = key;
  }

  /** On a connect: make sure the existing primary clone's `origin` is the
   *  plain URL. No token goes in it any more (a session asks the runner for
   *  the current one), so this only takes out a token an older runner wrote.
   *  Only the remote URL changes: nothing is fetched or checked out. Never
   *  throws, since a clone that cannot be rewritten must not fail the
   *  connect; false tells the caller, and the next lane sets it again. */
  async refreshOriginToken(): Promise<boolean> {
    try {
      const config = this.configProvider.readConfig(this.spaceSlug);
      if (!hasRepo(config)) return true;
      // A lane in flight sets its own URL last; let it finish first.
      await this.gitLanePromise?.catch(() => undefined);
      // A clone of another repo is wiped by the next full provision, which
      // tells by its origin. Rewriting it here would hide that.
      if (await this.repoChanged()) return true;
      await setPrimaryCloneOrigin(this.target(), buildCloneUrl(config.repoUrl));
      return true;
    } catch {
      // The reason is dropped, not returned: a git error can quote the URL,
      // token and all.
      return false;
    }
  }

  /** For a disconnect: take a token out of `origin` in the existing primary
   *  clone (which every worktree and `skills` share) and in the deploy
   *  checkout, a clone of its own. This runner never writes one there; an
   *  older one did, and a clone it left is migrated here if no lane ran since.
   *  Only the remote URLs change: nothing is fetched or checked out. Never
   *  throws, since a clone that cannot be rewritten must not fail the
   *  disconnect; false tells the caller a URL may still carry a token. */
  async stripOriginToken(): Promise<boolean> {
    let ok = true;
    try {
      // A lane in flight sets its own URL last; let it finish first.
      await this.gitLanePromise?.catch(() => undefined);
      const target = this.target();
      // From the clone's own URL, not the config's repo: a clone of another
      // repo keeps its identity, which is how provisioning tells (repoChanged).
      const origin = (
        await target.sh(
          `git -C ${target.paths.repo} remote get-url origin 2>/dev/null || true`
        )
      ).trim();
      const stripped = stripCloneUrlCredentials(origin);
      if (origin && stripped !== origin) {
        await setPrimaryCloneOrigin(target, stripped);
      }
    } catch {
      // The reason is dropped, not returned: a git error can quote the URL,
      // token and all.
      ok = false;
    }
    try {
      if (!(await stripWorkspaceOriginToken(this.spaceDir()))) ok = false;
    } catch {
      ok = false;
    }
    return ok;
  }

  /** Install the factiii plugin into every CLI: the hooks behind the session
   *  status dot, the skills this workspace provides, and the board MCP.
   *
   *  Installed at user scope in the RUNNER'S homes (agent-homes.ts): this
   *  process's CLAUDE_CONFIG_DIR, CODEX_HOME and GROK_HOME, which every
   *  command here inherits. So it loads in every runner session, in any folder, and in none
   *  of the person's own sessions on the machine. A plugin rather than
   *  hand-written config because the CLIs install and upgrade it themselves.
   *
   *  They all read the same manifest, so one marketplace serves them, and
   *  adding a marketplace or plugin that is already there is a no-op in each —
   *  which is what makes this safe on every ensure. */
  private async provisionPluginLane(): Promise<void> {
    // Rendered rather than installed from the shipped copy: the board MCP
    // entry is added at render time, and only on a paired runner. A host with
    // no runner token (desktop) installs nothing here, as before: a board
    // entry there would be a server that is always refused. See renderPlugin.
    // Once per machine, and before the early return below so the desktop app
    // (no plugin lane) runs it too: take out what an older runner wrote into
    // the person's default homes, where it reached every session they ran:
    // the plugin, the secrets allow rules and the OneDrive MCP entries.
    // The person's default homes are on this host, whatever target() is.
    await removeDefaultHomeLeftovers((cmd) => this.hostTarget().sh(cmd)).catch(
      () => false
    );
    // The person's own rules file and skills (~/.agents), linked into each
    // CLI's runner home, so all three read the same chain (clis/index.ts).
    await linkPersonFiles().catch(() => undefined);
    const root = this.hasBoardMcp()
      ? await renderPlugin().catch(() => null)
      : null;
    if (!root) return;
    // Each CLI's own install and upgrade steps (clis/*.ts).
    const cmd = AGENT_PROVIDERS.flatMap((cli) => CLIS[cli].pluginInstall(root))
      .map((step) => `${step} >/dev/null 2>&1 || true`)
      .join('; ');
    try {
      // The runner's CLI homes are on this host. The dev VM gets a copy of
      // the plugin from them (apps/runner/src/devVm), never a sign-in.
      await this.hostTarget().sh(cmd);
    } catch {
      // Best-effort, like the MCP lane. Without it the terminal still works;
      // the status dot just falls back to "alive" and the skill is missing.
    }
  }

  /** Let `factiii-secrets` past both CLIs' own gates (secrets-permission.ts):
   *  an allow rule merged into claude's user settings, and codex's own rules
   *  file, plus the rest of Codex's home the runner sets (codex-config.ts).
   *  In the homes the CLIs use here (`cliHomes`: the runner's own), so the
   *  person's own sessions get no rule. Only for a CLI whose config
   *  directory exists, so a machine without one gets nothing written for it.
   *  Best-effort, like the plugin lane: without it the CLI asks first, or
   *  claude's classifier refuses. */
  private async provisionSecretsRuleLane(): Promise<void> {
    // The runner's CLI homes, on this host (see the plugin lane).
    const target = this.hostTarget();
    try {
      const { claude: claudeDir, codex: codexDir } = cliHomes();
      const { repo, workspace } = target.paths;
      await Promise.all([
        writeClaudeSecretsRules(target, claudeDir),
        writeCodexSecretsRules(target, codexDir),
        // CLAUDE.md as Codex's project doc, this board's clone (and so each
        // of its worktrees) and workspace trusted, and the one-off "always
        // allow" answers pruned once per Codex home (codex-config.ts).
        writeCodexConfig(target, codexDir, [repo, workspace])
      ]);
    } catch {
      // Nothing to undo: each file is replaced whole by a rename, or not at all.
    }
  }

  /** Stage the plugin's `factiii-secrets` and `factiii-board-mcp` onto the
   *  agent's PATH.
   *
   *  A skill can only teach a command that exists. `paths.bin` is already the
   *  PATH prefix `agentEnv()` hands every spawn (it is how `factiii-expose`
   *  resolves), but nothing put anything there for a deploy run - so the
   *  skill would name a command the shell could not find.
   *
   *  Copied rather than symlinked: an `npm i -g @factiii/runner` upgrade
   *  replaces the package directory, and a link into the old one dangles.
   *  Re-copied whenever the sizes differ, which is what carries an upgrade
   *  through without re-copying on every ensure. */
  private async provisionBinLane(): Promise<void> {
    const source = pluginRoot();
    if (!source) return;
    // The host's bin: the dev VM sees it read-only, so it is staged here.
    const { bin } = this.hostTarget().paths;
    // [plugin file, name on PATH]. The session text keeps its hook's file
    // name in the plugin: renaming it would change the hook Codex trusted.
    const staged: [string, string][] = [
      [SECRETS_BIN, SECRETS_BIN],
      [BOARD_MCP_BIN, BOARD_MCP_BIN],
      ['session-context.sh', SESSION_CONTEXT_BIN]
    ];
    for (const [file, name] of staged) {
      const from = path.join(source, 'factiii', 'bin', file);
      const to = path.join(bin, name);
      try {
        // Contents, not size: the helper speaks a versioned protocol to the
        // bridge, so a same-size edit that did not re-stage would leave the
        // space refusing every request rather than merely running stale docs.
        const [src, staged] = await Promise.all([
          readFile(from),
          readFile(to).catch(() => null)
        ]);
        if (staged?.equals(src)) continue;
        await mkdir(bin, { recursive: true });
        await copyFile(from, to);
        await chmod(to, 0o755);
      } catch {
        // Best effort, like the plugin lane. A missing helper costs the agent
        // that one capability; it must not take the whole space down with it.
      }
    }
    // Factiii Dev: a session's `factiii-runner` must be Dev's. PATH may also
    // hold the real runner's global package, and this dir comes first.
    if (runnerDir() === devRunnerDir()) {
      await mkdir(bin, { recursive: true }).catch(() => {});
      await writeFile(path.join(bin, 'factiii-runner'), DEV_RUNNER_WRAPPER, {
        mode: 0o755
      }).catch(() => {});
    }
  }

  // Clear the OneDrive MCP entries older runners registered for this space
  // with both CLIs. No space registers one any more: the runner OneDrive index
  // was removed. Kept so a host that ran the old code tidies itself on the
  // next ensure. (The per-space board entries from before the board lane moved
  // into the plugin were only ever in the default homes, which
  // default-home-cleanup.ts clears.)
  private async provisionMcpLane(): Promise<void> {
    const oneDriveName = oneDriveMcpName(this.spaceSlug);
    const cmd = [
      // Pre-rename entries, when the name was the same for every space.
      `claude mcp remove factiii-onedrive --scope user >/dev/null 2>&1 || true`,
      `codex mcp remove factiii_onedrive >/dev/null 2>&1 || true`,
      // The runner OneDrive index's per-space entries.
      `claude mcp remove ${oneDriveName} --scope user >/dev/null 2>&1 || true`,
      `codex mcp remove ${codexMcpName(oneDriveName)} >/dev/null 2>&1 || true`
    ].join('; ');
    try {
      await this.hostTarget().sh(cmd);
    } catch {
      // Best-effort: a failure just leaves the stale entries to the next ensure.
    }
  }

  /** Bring a space back up at startup without a full provision, pruning
   *  worktree refs left by crashed runs. False when it never existed: neither
   *  a clone nor a workspace on disk. A board with no repository has only the
   *  workspace, and must come back too, or each restart asks to set it up
   *  again (and its sign-ins wait on that). */
  async reattachSpaceWorkspace(): Promise<boolean> {
    const target = this.target();
    try {
      await target.sh(
        `test -d ${target.paths.repo} || test -d ${target.paths.workspace}`
      );
    } catch {
      return false;
    }
    await this.ensureSecretsBridge().catch(() => undefined);
    await ensureRedis(target).catch(() => {});
    await ensureStateStore(target).catch(() => {});
    await pruneWorktrees(target).catch(() => {});
    // Both lanes, not just MCP: a runner that self-updates and restarts comes
    // straight here, and `ensureSpaceWorkspace` then returns early forever
    // because this sets `ready`. Without these, an upgraded runner keeps
    // serving the OLD staged helper and plugin for the life of the space.
    await Promise.all([
      this.provisionPluginLane(),
      this.provisionBinLane(),
      this.provisionSecretsRuleLane()
    ]);
    await this.provisionMcpLane();
    await this.restoreTerminals();
    await this.applyTerminalConfig();
    this.ready = true;
    return true;
  }

  /** Push a changed tmux config into the server that is already running.
   *
   *  tmux reads `-f` only when it STARTS, so a config a runner update changed
   *  would otherwise sit unread until every session on the host died. Sourcing
   *  it reaches the live sessions and costs no process its life, which is why
   *  this half never has to bother the user - unlike the env half, where a
   *  restart is the only way in.
   *
   *  Runs AFTER the plugin and helper lanes above, deliberately: those are two
   *  of the inputs the digest covers, and recording one before they finish
   *  would stamp a state the runner is about to invalidate. */
  /** Bring this space's tabs back after the tmux server died (a reboot, or a
   *  kill). A runner restart needs none of this — tmux outlives us.
   *
   *  Structure only: every tab returns as a fresh shell.
   *
   *  Each restored pane is respawned, because resurrect rebuilds panes on the
   *  DEFAULT shell with no bin dir on PATH, and stamped, because it saves no
   *  user options and an unstamped session would read as stale on every boot. */
  private async restoreTerminals(): Promise<void> {
    try {
      const target = this.target();
      await ensureTmuxResurrect(target);
      const root = target.paths.root;
      // In turn with every other space on this host: see withTmuxRestoreTurn.
      await withTmuxRestoreTurn(() =>
        this.restoreTerminalsInTurn(target, root)
      );
    } catch {
      // Best effort: the fallback is the single fresh tab users had before.
    }
  }

  private async restoreTerminalsInTurn(
    target: ExecTarget,
    root: string
  ): Promise<void> {
    // Ownership read off the pane's directory rather than stored: ours sit
    // under this space's root, another space's under its sibling. One tmux
    // server serves every space, so the distinction matters.
    //
    // A tab a neighbour's restore rebuilt and nobody has respawned yet is
    // still ours to finish, and not a sign that our tabs are up.
    const unclaimed = unclaimedTmuxRestores(target);
    const before = await tmuxPanePaths(target);
    const mineUp = [...before].some(
      ([name, dir]) =>
        name.startsWith('terminal-') &&
        dir.startsWith(root) &&
        !unclaimed.has(name)
    );
    // The common case: a runner restart leaves everything running.
    if (mineUp) return;

    const mineWaiting = [...unclaimed].some((name) =>
      (before.get(name) ?? '').startsWith(root)
    );
    if (!mineWaiting) {
      const restored = await resurrectRestore(target);
      // Absent a moment ago: one already up may have work running that a
      // respawn would kill without warning.
      for (const name of restored) {
        if (!before.has(name)) unclaimed.add(name);
      }
    }
    const paths = await tmuxPanePaths(target);
    // Ours only: a neighbour's tab would be rebuilt on OUR bin dir and env.
    const revived = [...unclaimed].filter((name) =>
      (paths.get(name) ?? '').startsWith(root)
    );
    if (revived.length === 0) return;
    const digest = await terminalDigest(target).catch(() => '');
    // A tab of a session with its own port block gets that block back, not
    // the board's (port-blocks.ts). Tabs are `terminal-<postId>-<tab>`.
    const blocks = [...sessionPortBlocks(root)].map(
      ([postId, ports]) => [`terminal-${safeTmuxName(postId)}-`, ports] as const
    );
    for (const session of revived) {
      const ports = blocks.find(([prefix]) => session.startsWith(prefix))?.[1];
      unclaimed.delete(session);
      await keepOneTmuxPane(target, session);
      // The tab's own secrets token (exec.ts tabSecretsToken), on the pane
      // and on the session, so a pane split later carries it too.
      const tabToken = tabSecretsToken(target.paths.root, session);
      await setTmuxSessionEnv(target, session, SECRETS_TOKEN_ENV, tabToken);
      await respawnTmuxPane({
        target,
        session,
        argv: [
          'bash',
          '-c',
          terminalInitScript(
            paths.get(session) || target.paths.workspace,
            target.paths.bin
          )
        ],
        cwd: paths.get(session) || target.paths.workspace,
        env: {
          ...target.stateEnv(),
          ...(ports ? { FACTIII_PORTS: ports.join(',') } : {}),
          [SECRETS_TOKEN_ENV]: tabToken
        }
      }).catch(() => {});
      if (digest) {
        await setTmuxSessionOption(target, session, TERMINAL_FP_OPTION, digest);
      }
    }
  }

  private async applyTerminalConfig(): Promise<void> {
    // Unconditional: `source-file` is idempotent and `startTmuxSession`
    // rewrites this file on every attach anyway, so tracking whether it ran
    // would be more state than it saves.
    await sourceTmuxConf(this.target()).catch(() => {
      // No server running means no session to update, and the next one to
      // start reads the file itself.
    });
  }

  async ensureSetup(): Promise<{ ready: boolean }> {
    await this.ensureSpaceWorkspace();
    return { ready: true };
  }

  /** Worktree names in use in every repo of the board: tmux session names
   *  and the launcher's check are per board, so a name is too. */
  async bareWorkNames(): Promise<string[]> {
    const config = this.configProvider.readConfig(this.spaceSlug);
    // No repo, no worktrees: every name is free.
    if (!hasRepo(config)) return [];
    await this.ensureSpaceWorkspace();
    const names = await Promise.all(
      this.usableRepos(config).map((r) => listWorkNames(this.repoTarget(r.id)))
    );
    return [...new Set(names.flat())];
  }

  /** `repo`: an extra repo (resolveRepo). Absent: the main repo. */
  async cardRemoteBranches(repo?: string): Promise<string[]> {
    const config = this.configProvider.readConfig(this.spaceSlug);
    if (!hasRepo(config)) return [];
    const { id } = this.resolveRepo(repo);
    // Branches come from the primary clone's origin, so ensure the workspace
    // (and its clone) exist first, and refetch: a branch pushed since this
    // space was provisioned is otherwise missing from the picker.
    await this.ensureSpaceWorkspace(undefined, true);
    this.assertRepoReady(id);
    const target = this.repoTarget(id);
    return listRemoteBranches(target, target.paths.repo);
  }

  destroy(): void {
    this.ready = false;
    this.setupPromise = null;
    // Before the socket goes: a caller blocked at the gate would otherwise sit
    // on a prompt nobody is left to answer.
    this.gate.destroy();
    // The key must not outlive the space that held it.
    this.window.destroy();
    this.sessionWindows.destroy();
    void this.secretsBridge?.close();
    this.secretsBridge = null;
    // Nothing survives the process, so no row should claim it is still going.
    this.activity.destroy();
  }
}
