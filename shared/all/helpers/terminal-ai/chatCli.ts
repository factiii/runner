// The CLIs a session's chat can run (.specs/card-sessions.md "Session chat"): what
// the chat needs of each, so chatRun.ts and chatTranscript.ts never ask which
// one it is: Claude Code, Codex and Grok. A session's chat runs the session's own CLI: headless, one run
// per turn, resuming its conversation, and reads the turn back from that
// CLI's own session file. The terminal is the same conversation in the CLI's
// full screen; only one of the two holds it at a time.
//
// A new CLI is one more entry in CHAT_CLIS: how it runs headless (spawnAgent
// knows its argv and its JSON stream), where its session files are and how
// to read a line of one, how to find it open in one of the session's tabs,
// close it there, and open it there again.

import type { AgentProvider, CodexAccess } from '../../domains/electron';
import type { SpawnAgentOptions } from '../board-agent-core/agent';
import type { LaunchInput } from '../board-agent-core/clis';
import { permissionModeFor } from '../board-agent-core/clis/claude';
import { CODEX_MEMBER_CONFIG } from '../board-agent-core/codex-permissions';
import type { ExecTarget } from '../board-agent-core/exec';
import { claudeHome, findAgentPane, SESSION_ID_RE } from './chatPane';
import { codexHome, grokHome } from './chatHistory';
import { startTerminalAgent, stopTerminalAgent } from './chatTerminal';
import { parseTranscriptLine, type ChatEvent } from './chatTranscript';
import {
  findCodexPane,
  isCodexCommand,
  isGrokCommand,
  paneConversation,
  startCodexAgent,
  startGrokAgent,
  stopCodexAgent
} from './codexPane';
import { parseCodexLine } from './codexTranscript';
import { GROK_LINES_SCRIPT, parseGrokLine } from './grokTranscript';

/** The CLI open in one of the session's tabs. */
export type ChatPane = {
  /** tmux's id for the pane, `%4`. */
  paneId: string;
  /** The conversation open there, when the CLI records it (Claude does;
   *  Codex and Grok say it in their hooks, read for one tab asked for by
   *  `only`; otherwise the chat's own is taken to be the one). */
  conversation?: string;
  /** Where it runs, when the CLI records it. */
  cwd?: string;
  /** Close it (TERM, then KILL): the tab drops back to its shell. */
  stop: () => Promise<void>;
};

/** The headless run's options for spawnAgent, past the prompt and the
 *  session's env. */
export type HeadlessOptions = Pick<
  SpawnAgentOptions,
  | 'allowedTools'
  | 'disallowedTools'
  | 'permissionMode'
  | 'model'
  | 'codexConfig'
>;

export type ChatCli = {
  id: AgentProvider;
  /** As the chat names it: "Claude", "Codex", "Grok". */
  label: string;
  /** The session file of `conversation`, started in `cwd`; null when there
   *  is none yet. */
  transcriptFile: (
    target: ExecTarget,
    cwd: string,
    conversation: string
  ) => Promise<string | null>;
  /** The chat's events in one line of that file. */
  parseLine: (line: string) => ChatEvent[];
  /** For a session file that is not lines (Grok's database): shell that
   *  writes the lines of the file "$f" to the file "$t", read in its place. */
  lines?: string;
  /** The tab it is open in, the lowest when several are; with `only` (a
   *  pane id), in that pane or null. */
  findPane: (
    target: ExecTarget,
    postId: string,
    only?: string
  ) => Promise<ChatPane | null>;
  /** Open it in the session's first tab idle at its prompt (only `pane`,
   *  when given), on `conversation` when there is one. False when no tab is
   *  free. */
  openInTab: (
    target: ExecTarget,
    postId: string,
    conversation: string | undefined,
    opts: {
      pane?: string;
      /** The board's access level, for all three CLIs. */
      codexAccess: CodexAccess;
      /** Who holds the session (clis/index.ts LaunchInput). */
      holderRole: 'owner' | 'member';
    }
  ) => Promise<boolean>;
  headless: (opts: {
    codexAccess: CodexAccess;
    /** The chat's /model, '' for the CLI's default. */
    model: string;
    holderRole: 'owner' | 'member';
  }) => HeadlessOptions;
  /** Whether a new conversation's id is picked here, before the run
   *  (Claude's and Grok's --session-id). Else the CLI names it as the run starts
   *  (Codex's thread.started), through spawnAgent's onSessionId. */
  namesNewConversation: boolean;
  /** What the CLI says when told to resume a conversation it does not
   *  have: the chat starts a new one with the same message. */
  noConversation: RegExp;
  /** What to type into it, open in a tab, for the chat's /clear,
   *  /compact and /model (null: its /model takes no name). */
  typed: { clear: string; compact: string; model: string | null };
};

/** A tab's launch, from the chat's view of the board and the holder. */
const launchOf = (
  target: ExecTarget,
  opts: { codexAccess: CodexAccess; holderRole: 'owner' | 'member' }
): LaunchInput => ({
  access: opts.codexAccess,
  holderRole: opts.holderRole,
  paths: target.paths
});

const claude: ChatCli = {
  id: 'claude',
  label: 'Claude',
  // `$CLAUDE_CONFIG_DIR/projects/<cwd slug>/<id>.jsonl`; the slug is the
  // CLI's own: every character but a letter or digit becomes `-`.
  transcriptFile: (target, cwd, conversation) =>
    Promise.resolve(
      SESSION_ID_RE.test(conversation)
        ? `${claudeHome(target)}/projects/${cwd.replace(/[^A-Za-z0-9]/g, '-')}/${conversation}.jsonl`
        : null
    ),
  parseLine: parseTranscriptLine,
  findPane: async (target, postId, only) => {
    const pane = await findAgentPane(target, postId, only);
    return pane
      ? {
          paneId: pane.paneId,
          conversation: pane.sessionId,
          cwd: pane.cwd,
          stop: () => stopTerminalAgent(target, pane)
        }
      : null;
  },
  openInTab: (target, postId, conversation, { pane, ...opts }) =>
    startTerminalAgent(
      target,
      postId,
      conversation,
      pane,
      launchOf(target, opts)
    ),
  headless: ({ codexAccess, model, holderRole }) => ({
    // As in the terminal: auto mode's classifier decides each action, or
    // nothing asks on a board set to full access.
    allowedTools: '',
    ...(holderRole === 'member' ? { disallowedTools: 'SendMessage' } : {}),
    permissionMode: permissionModeFor(codexAccess),
    model: model || undefined
  }),
  namesNewConversation: true,
  noConversation: /no conversation found/i,
  typed: { clear: '/clear', compact: '/compact', model: '/model' }
};

/** Where each Codex conversation's file was found, by home and id: the
 *  file never moves, and finding it is a walk of every day's folder. */
const codexFiles = new Map<string, string>();

// The rollout file of thread $2 under Codex home $1, whichever day it
// started on. Nothing when there is none yet.
const CODEX_FIND_SCRIPT = [
  'for f in "$1"/sessions/*/*/*/rollout-*-"$2".jsonl; do',
  '  [ -f "$f" ] && { printf \'%s\' "$f"; exit 0; }',
  'done'
].join('\n');

/** A Codex or Grok tab, found by its process; with `only` (one agent of
 *  several), that tab and the conversation its hooks reported. */
async function hookedPane(
  target: ExecTarget,
  postId: string,
  isCommand: (command: string) => boolean,
  only?: string
): Promise<ChatPane | null> {
  const pane = await findCodexPane(target, postId, isCommand, only);
  if (!pane) return null;
  const conversation = only
    ? await paneConversation(target, pane.paneId)
    : undefined;
  return {
    paneId: pane.paneId,
    ...(conversation ? { conversation } : {}),
    stop: () => stopCodexAgent(target, pane)
  };
}

const codex: ChatCli = {
  id: 'codex',
  label: 'Codex',
  // `$CODEX_HOME/sessions/YYYY/MM/DD/rollout-<time>-<id>.jsonl`, one file
  // per conversation whatever folder it ran in (resumes append to it).
  transcriptFile: async (target, _cwd, conversation) => {
    if (!SESSION_ID_RE.test(conversation)) return null;
    const home = codexHome(target);
    if (!home) return null;
    const key = `${home}\0${conversation}`;
    const known = codexFiles.get(key);
    if (known) return known;
    const found = (
      await target
        .run(['sh', '-c', CODEX_FIND_SCRIPT, 'sh', home, conversation])
        .catch(() => '')
    ).trim();
    if (!found.startsWith('/')) return null;
    codexFiles.set(key, found);
    return found;
  },
  parseLine: parseCodexLine,
  findPane: (target, postId, only) =>
    hookedPane(target, postId, isCodexCommand, only),
  // The board's access and the holder, as a terminal launch opens Codex.
  openInTab: (target, postId, conversation, { pane, ...opts }) =>
    startCodexAgent(target, postId, conversation, launchOf(target, opts), pane),
  headless: ({ codexAccess, model, holderRole }) => ({
    allowedTools: '',
    // codexArgs: 'auto' is the standard sandbox (codex-permissions.ts);
    // full access runs with no sandbox and no prompts, as in a tab.
    permissionMode: permissionModeFor(codexAccess),
    // The chat's /model, as Ask sets Codex's (codexArgs takes no model:
    // card AI's Claude names would reach it); its configured one without.
    codexConfig: [
      ...(model ? [`model="${model}"`] : []),
      ...(holderRole === 'member' ? [CODEX_MEMBER_CONFIG] : [])
    ]
  }),
  namesNewConversation: false,
  noConversation: /no rollout found|no conversation found/i,
  // Codex's word for /clear is /new.
  typed: { clear: '/new', compact: '/compact', model: null }
};

const grok: ChatCli = {
  id: 'grok',
  label: 'Grok',
  // `$GROK_HOME/agent-host/sessions/<id>/session.sqlite` (grok 2.0.13), one
  // database per conversation whatever folder it ran in: a store of hashed
  // records, read back as lines by GROK_LINES_SCRIPT (grokTranscript.ts).
  transcriptFile: (target, _cwd, conversation) => {
    const home = grokHome(target);
    return Promise.resolve(
      home && SESSION_ID_RE.test(conversation)
        ? `${home}/agent-host/sessions/${conversation}/session.sqlite`
        : null
    );
  },
  parseLine: parseGrokLine,
  lines: GROK_LINES_SCRIPT,
  // Found as Codex is, by its process on a tab's tty: it records no pane.
  findPane: (target, postId, only) =>
    hookedPane(target, postId, isGrokCommand, only),
  openInTab: (target, postId, conversation, { pane, ...opts }) =>
    startGrokAgent(target, postId, conversation, launchOf(target, opts), pane),
  // As in the terminal: auto mode's safety check decides each action, or
  // nothing asks on a board set to full access. The chat's /model; its
  // configured one without. No member limit to add: Grok's model has no
  // tool that reaches another session (clis/grok.ts).
  headless: ({ codexAccess, model }) => ({
    allowedTools: '',
    permissionMode: permissionModeFor(codexAccess),
    model: model || undefined
  }),
  namesNewConversation: true,
  noConversation: /no session found/i,
  // Grok's /new, as Codex's; /clear is its alias.
  typed: { clear: '/new', compact: '/compact', model: '/model' }
};

export const CHAT_CLIS: Record<AgentProvider, ChatCli> = {
  claude,
  codex,
  grok
};

/** Every CLI with a chat, for walking all of them. */
export const ALL_CHAT_CLIS: ChatCli[] = [claude, codex, grok];

export const chatCli = (provider: AgentProvider | undefined): ChatCli =>
  CHAT_CLIS[provider ?? 'claude'] ?? claude;
