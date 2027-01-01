import type {
  AgentProvider,
  TerminalClientMessage,
  TerminalServerMessage
} from '../../domains/electron';
import { isCardPostId } from '../board-agent-core/boardTerminal';
import type { LaunchInput } from '../board-agent-core/clis';
import {
  CODEX_ACCESS_DEFAULT,
  type CodexAccess
} from '../board-agent-core/codex-permissions';
import {
  type ExecTarget,
  sessionToken,
  tabOfSecretsToken,
  tabSecretsToken
} from '../board-agent-core/exec';
import { terminalBootCommand } from '../board-agent-core/git-connections';
import { sessionPortsEnv } from '../board-agent-core/port-blocks';
import { SECRETS_TOKEN_ENV } from '../board-agent-core/providers';
import {
  respawnTmuxPane,
  resurrectSave,
  safeTmuxName,
  setTmuxSessionEnv,
  setTmuxSessionOption,
  startTmuxSession,
  tmuxCli,
  type TmuxSession,
  tmuxSessionEnvValue,
  tmuxSessionExists
} from '../board-agent-core/tmux';
import type { CardAIConfig } from '../board-agent-core/session';
import { chunkWire } from '../wireChunk';
import { TERMINAL_FP_OPTION, terminalDigest } from './digest';
import { newAgentCommand, terminalInitScript } from './initScript';
import { noteTerminalInput } from './typing';

// One shell per (data channel, sessionId), streamed back only on the
// originating channel - never broadcast to paired devices.

type Send = (frame: string) => void;

// tmux session names must be filesystem-safe. We prefix to namespace our
// sessions away from anything the user might create manually.
export function tmuxName(terminalKey: string): string {
  return `terminal-${safeTmuxName(terminalKey)}`;
}

/** A tab's env: the space's, the session's own FACTIII_PORTS block
 *  (port-blocks.ts; the board's for a session with none), which session it
 *  belongs to (FACTIII_SESSION), which the board MCP's session tools go by
 *  (session-card-tools.ts), with the secret that proves it
 *  (FACTIII_SESSION_TOKEN, exec.ts sessionToken), and the tab's own
 *  credential for the secrets socket (FACTIII_SECRETS_TOKEN, exec.ts
 *  tabSecretsToken), good while its tmux session `tmuxSession` holds it.
 *  A fresh one on each call: only a create keeps it (`new-session -A` sets
 *  no env on an attach). */
export function sessionEnv(
  target: ExecTarget,
  postId: string,
  tmuxSession: string
): Record<string, string> {
  return {
    ...target.stateEnv(),
    ...sessionPortsEnv(target.paths.root, postId),
    FACTIII_SESSION: postId,
    FACTIII_SESSION_TOKEN: sessionToken(target.paths.root, postId),
    [SECRETS_TOKEN_ENV]: tabSecretsToken(target.paths.root, tmuxSession)
  };
}

/**
 * Restart one tab's process on a freshly built init command. The tmux session
 * survives, so the tab keeps its place and an attached client stays attached;
 * only what ran inside it dies.
 *
 * No resume id and no card brief: a restart drops to a bare shell. Passing them
 * would boot a second agent on a card that may already have one.
 */
export async function restartTerminalSession(opts: {
  target: ExecTarget;
  postId: string;
  terminalKey: string;
  cwd: string;
}): Promise<void> {
  const { target, postId, terminalKey, cwd } = opts;
  const session = tmuxName(terminalKey);
  const env = sessionEnv(target, postId, session);
  // The tab keeps its own token: a pane split off it still holds that one.
  const held = await tmuxSessionEnvValue(target, session, SECRETS_TOKEN_ENV);
  if (held && tabOfSecretsToken(target.paths.root, held) === session) {
    env[SECRETS_TOKEN_ENV] = held;
  }
  await respawnTmuxPane({
    target,
    session,
    argv: ['bash', '-c', terminalInitScript(cwd, target.paths.bin)],
    cwd,
    // Rebuilt rather than inherited: picking up an env the session was created
    // too early to see is half the reason to restart at all.
    env
  }).catch(() => {
    // The pane can go between the caller's decision and this call - best
    // effort, like killTmuxSession.
  });
  // The session's own env too, so a tab from before per-tab tokens stops
  // carrying the old space token (space-core.ts `legacyTokenLive`).
  await setTmuxSessionEnv(
    target,
    session,
    SECRETS_TOKEN_ENV,
    env[SECRETS_TOKEN_ENV]
  );
  // The pane now runs today's build. Without this the tab reads stale forever
  // and the prompt never clears.
  await terminalDigest(target)
    .then((digest) =>
      setTmuxSessionOption(
        target,
        tmuxName(terminalKey),
        TERMINAL_FP_OPTION,
        digest
      )
    )
    .catch(() => {
      // Worst case the tab is asked about once more.
    });
}

export class TerminalManager {
  private sessions = new Map<string, TmuxSession>();

  constructor(
    private send: Send,
    private getCardTarget: (postId: string) => ExecTarget | null,
    // The card's agent cwd (its worktree). The terminal must cd here so a
    // --resume finds the CLI thread keyed by that dir.
    private getCardWorkdir: (postId: string) => string | null,
    // The board's access level for this card, for whichever CLI it starts
    // (codex-permissions.ts), read at each launch. Absent: standard.
    private getCodexAccess: (postId: string) => CodexAccess = () =>
      CODEX_ACCESS_DEFAULT,
    // The session's chat holds its Claude conversation now (chatRun.ts
    // claimTab): a tab created meanwhile boots to its shell, and Claude opens
    // in it when the chat's turn ends. Absent: never.
    private chatClaimsTab: (postId: string) => boolean = () => false,
    // What the board starts in a new terminal (git-connections.ts
    // terminalBootCommand): read at the launch of a tab asked to start it
    // (`bootDefault`). Absent: a plain shell.
    private getTerminalDefault: (
      postId: string
    ) => Pick<
      CardAIConfig,
      'terminalDefault' | 'terminalCommand'
    > | null = () => null,
    // Who holds the session, for its CLI's member limits (clis/index.ts
    // LaunchInput). Absent: the owner.
    private getHolderRole: (postId: string) => 'owner' | 'member' = () =>
      'owner'
  ) {}

  /** Terminals this link has attached now (the runner owner's Remote
   *  connections counts them per link). */
  get openCount(): number {
    return this.sessions.size;
  }

  handle(msg: TerminalClientMessage): void {
    switch (msg.op) {
      case 'open':
        void this.open(msg);
        return;
      case 'stdin':
        this.stdin(msg.sessionId, msg.data);
        return;
      case 'resize':
        void this.resize(msg.sessionId, msg.cols, msg.rows);
        return;
      case 'close':
        this.close(msg.sessionId);
        return;
      case 'kill':
        void this.killTmuxSession(msg.postId, msg.terminalKey);
        return;
      case 'restart':
        void this.restart(msg.postId, msg.terminalKey);
        return;
    }
  }

  private async open(
    msg: Extract<TerminalClientMessage, { op: 'open' }>
  ): Promise<void> {
    if (this.sessions.has(msg.sessionId)) {
      this.emitError(msg.sessionId, 'Session already open.');
      return;
    }

    const target = this.getCardTarget(msg.postId);
    if (!target) {
      this.emitError(
        msg.sessionId,
        `No active card session for postId=${msg.postId}.`
      );
      return;
    }

    const tmuxSession = tmuxName(msg.terminalKey);

    // Before the attach-or-create below: the only moment the two can be told
    // apart. Stamping an existing session would erase the staleness we are
    // looking for.
    const creating = !(await tmuxSessionExists(target, tmuxSession));

    // The tab that boots the agent (the primary one), created while the
    // chat's Claude is on a turn: resuming here would be a second CLI on the
    // conversation, and a brief a second agent. It boots to its shell, and
    // the chat opens Claude in it once the turn ends.
    const bootsAgent = Boolean(
      msg.resumeAgentSessionId || msg.briefCard || msg.resumeProvider
    );
    const chatHolds =
      creating &&
      bootsAgent &&
      (msg.resumeProvider ?? 'claude') === 'claude' &&
      this.chatClaimsTab(msg.postId);

    // Only when there's no thread to resume: a resumed conversation already
    // knows the card. The id check is what keeps the prompt shell-inert -
    // synthetic launcher/board ids never reach a command line.
    const cardPostId =
      msg.briefCard &&
      !msg.resumeAgentSessionId &&
      !chatHolds &&
      isCardPostId(msg.postId)
        ? msg.postId
        : undefined;

    // The board's default for a new terminal, on the first tab of a session
    // opened on the Terminal. Never over a resume or a brief, nor while the
    // chat holds the conversation: the session is the chat's or the
    // terminal's, not both. A card's id never gets here (briefCard does).
    const boot =
      creating &&
      msg.bootDefault &&
      !msg.resumeAgentSessionId &&
      !cardPostId &&
      !isCardPostId(msg.postId) &&
      !this.chatClaimsTab(msg.postId)
        ? this.getTerminalDefault(msg.postId)
        : null;

    const init = this.buildInit(target, msg.postId, {
      resumeAgentSessionId: chatHolds ? undefined : msg.resumeAgentSessionId,
      provider: msg.resumeProvider,
      cardPostId,
      boot
    });

    try {
      const session = await startTmuxSession({
        target,
        session: tmuxSession,
        // Attach if it exists, else create. This is what makes the shell
        // survive modal close/reopen: the server holds it, we just view.
        attachExisting: true,
        size: { cols: msg.cols, rows: msg.rows },
        // Without these, `claude` in the shell reads the default ~/.claude and
        // asks to sign in, while the agent spawns (which pass agentEnv) don't.
        env: sessionEnv(target, msg.postId, tmuxSession),
        argv: init.argv
      });

      this.sessions.set(msg.sessionId, session);

      // A session created now runs today's config by definition. Sessions
      // predating the stamp carry none and read as stale, which is honest.
      if (creating) {
        // The layout changed, so write it out. On create and close rather
        // than on a timer: a save every fifteen minutes loses the tab made
        // three minutes before a crash.
        void resurrectSave(target);
        void terminalDigest(target)
          .then((digest) =>
            setTmuxSessionOption(
              target,
              tmuxSession,
              TERMINAL_FP_OPTION,
              digest
            )
          )
          .catch(() => {
            // An unstamped session reads as stale and prompts once. Cheap
            // enough that it must never block opening a terminal.
          });
      }

      session.onData((data) =>
        this.emit({
          type: 'terminal',
          op: 'stdout',
          sessionId: msg.sessionId,
          data: data.toString('base64')
        })
      );

      session.onError((err) => {
        this.cleanup(msg.sessionId);
        this.emitError(msg.sessionId, err.message);
      });

      session.onClose((code) => {
        if (!this.sessions.has(msg.sessionId)) return;
        this.cleanup(msg.sessionId);
        this.emit({
          type: 'terminal',
          op: 'exit',
          sessionId: msg.sessionId,
          code
        });
      });

      this.emit({ type: 'terminal', op: 'opened', sessionId: msg.sessionId });
    } catch (err) {
      this.emitError(
        msg.sessionId,
        err instanceof Error ? err.message : String(err)
      );
    }
  }

  /** What tmux runs for a tab, and where. One builder so `open` and `restart`
   *  cannot drift. */
  private buildInit(
    target: ExecTarget,
    postId: string,
    agent?: {
      resumeAgentSessionId?: string;
      provider?: AgentProvider;
      cardPostId?: string;
      boot?: Pick<CardAIConfig, 'terminalDefault' | 'terminalCommand'> | null;
    }
  ): { argv: string[]; cwd: string } {
    const cwd = this.getCardWorkdir(postId) || target.paths.workspace;
    const launch: LaunchInput = {
      access: this.getCodexAccess(postId),
      holderRole: this.getHolderRole(postId),
      paths: target.paths
    };
    return {
      cwd,
      argv: [
        'bash',
        '-c',
        terminalInitScript(
          cwd,
          target.paths.bin,
          agent?.resumeAgentSessionId,
          agent?.provider,
          agent?.cardPostId,
          launch,
          agent?.boot
            ? (terminalBootCommand(agent.boot, {
                claude: newAgentCommand('claude', launch),
                codex: newAgentCommand('codex', launch),
                grok: newAgentCommand('grok', launch)
              }) ?? undefined)
            : undefined
        )
      ]
    };
  }

  /** Restart the tab's process while keeping the tab. */
  private async restart(postId: string, terminalKey: string): Promise<void> {
    const target = this.getCardTarget(postId);
    if (!target) return;
    await restartTerminalSession({
      target,
      postId,
      terminalKey,
      cwd: this.getCardWorkdir(postId) || target.paths.workspace
    });
  }

  private stdin(sessionId: string, b64: string): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    const data = Buffer.from(b64, 'base64');
    // An inbox message waits while the person is mid-line here (typing.ts).
    noteTerminalInput(session.session, data.toString());
    session.write(data);
  }

  private async resize(
    sessionId: string,
    cols: number,
    rows: number
  ): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    if (!Number.isInteger(cols) || !Number.isInteger(rows)) return;
    if (cols < 1 || rows < 1) return;
    await session.resize(cols, rows).catch(() => {
      // session died between the client's resize and ours
    });
  }

  private close(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    // Drop it first: killing our own client must not read as the session
    // ending. The server keeps the bash for the next attach.
    this.sessions.delete(sessionId);
    session.detach();
  }

  /** Tear down the tmux session for a tab. Used when the user explicitly
   *  removes a tab (the X button), not on transient detach. */
  private async killTmuxSession(
    postId: string,
    terminalKey: string
  ): Promise<void> {
    const target = this.getCardTarget(postId);
    if (!target) return;
    await target
      .sh(
        `${tmuxCli(target)} kill-session -t ${tmuxName(terminalKey)} 2>/dev/null || true`
      )
      .catch(() => {
        // session may already be gone — best-effort
      });
    // One fewer tab to bring back after a reboot.
    await resurrectSave(target);
  }

  destroyAll(): void {
    for (const sessionId of [...this.sessions.keys()]) {
      this.close(sessionId);
    }
  }

  private cleanup(sessionId: string): void {
    this.sessions.delete(sessionId);
  }

  private emitError(sessionId: string, message: string): void {
    this.emit({ type: 'terminal', op: 'error', sessionId, message });
  }

  private emit(msg: TerminalServerMessage): void {
    const wire = JSON.stringify(msg);
    for (const frame of chunkWire(wire)) this.send(frame);
  }
}
