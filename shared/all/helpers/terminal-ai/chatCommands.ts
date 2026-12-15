// The commands a session's chat box takes, the same for Claude Code, Codex
// and Grok: /resume, /clear, /model, /compact and Stop. Each is mapped to what
// the session's CLI accepts (the runner does that, chatRun.ts and
// codexPane.ts). Every CLI takes all of them (/model for Codex and Grok since
// Jon 2026-12-13).
//
// No node imports: web and mobile read this table too.

import type { AgentProvider } from '../../domains/electron';
import {
  CODEX_ASK_MODELS,
  GROK_ASK_MODELS
} from '../../validators/oakboxBackend';

export type ChatCommand =
  | 'resume'
  | 'clear'
  | 'model'
  | 'compact'
  | 'interrupt';

/** The ones the runner runs (bareChatCommand). /resume opens the map of past
 *  conversations instead, and Stop is bareChatInterrupt. */
export type RunnerChatCommand = Extract<
  ChatCommand,
  'clear' | 'model' | 'compact'
>;

/** What the chat calls the session's agent: "Ask Codex…", "Message Claude…". */
export const CHAT_AGENT_NAME: Record<AgentProvider, string> = {
  claude: 'Claude',
  codex: 'Codex',
  grok: 'Grok'
};

/** Whether a failed turn's error means the CLI is signed out on the runner
 *  (Claude says "Not logged in · Please run /login"; Codex points at
 *  `codex login`). Sign-in is the runner's, not the chat's to do. */
export const isSignedOutError = (error: string): boolean =>
  /not logged in|not signed in|\/login|codex login|grok login/i.test(error);

/** In the order the chat box draws them. */
export const CHAT_COMMANDS: {
  command: ChatCommand;
  label: string;
  hint: string;
}[] = [
  { command: 'resume', label: '/resume', hint: 'Pick up a past conversation' },
  { command: 'clear', label: '/clear', hint: 'Start a new conversation' },
  { command: 'model', label: '/model', hint: 'Change the model' },
  {
    command: 'compact',
    label: '/compact',
    hint: 'Summarize to free up context'
  },
  { command: 'interrupt', label: 'Stop', hint: 'Stop the running turn (Esc)' }
];

/** What `/model` offers for each CLI: Claude's own aliases, so they follow
 *  whatever model each currently names, and Codex's and Grok's from the
 *  lists Ask picks from (validators/oakboxBackend.ts). `default` drops the
 *  choice. */
export const CHAT_MODELS: Record<AgentProvider, readonly string[]> = {
  claude: ['default', 'opus', 'sonnet', 'haiku'],
  codex: ['default', ...CODEX_ASK_MODELS],
  grok: ['default', ...GROK_ASK_MODELS]
};

/** A model name as the CLIs take one (`opus`, `claude-opus-4-1`,
 *  `sonnet[1m]`). Validated, not quoted: it is typed into a terminal. */
export const MODEL_RE = /^[A-Za-z0-9._[\]-]{1,64}$/;

/** A shared command typed in the chat box (`/clear`, `/model opus`), or null
 *  for anything else, which goes to the agent as typed (`/cost`, a prompt).
 *  `/new` is Codex's and Grok's word for /clear, and `/stop` is the Stop button. */
export function parseChatCommand(
  text: string
): { command: ChatCommand; arg: string } | null {
  const match =
    /^\/(resume|clear|new|model|compact|stop|interrupt)(?:\s+([\s\S]*))?$/i.exec(
      text.trim()
    );
  if (!match) return null;
  const word = match[1]!.toLowerCase();
  const arg = (match[2] ?? '').trim();
  if (word === 'new') return { command: 'clear', arg };
  if (word === 'stop') return { command: 'interrupt', arg };
  return { command: word as ChatCommand, arg };
}
