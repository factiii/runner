// What tmux runs when it creates a terminal tab.
//
// Its own module so the digest can hash it without importing the manager that
// runs it — one file holding both would be an import cycle.

import type { AgentProvider } from '../../domains/electron';
import { shellQuote } from '../board-agent-core/codex-permissions';
import { CLAUDE_SECRETS_RULES } from '../board-agent-core/secrets-permission';

// Colored prompt. `--norc -i` keeps a system/user .bashrc from clobbering our
// PS1. Runs once per session; later attaches reuse the same bash.
//
// Exported for the digest: this is the part that MUTATES the shell, so it is
// the part a running shell cannot pick up again.
export function terminalPrelude(cwd: string, binDir: string): string {
  return [
    // cd in-script, falling back to $HOME. Must match the agent's worktree:
    // the CLIs key transcripts by cwd, so --resume needs it.
    `cd ${cwd} 2>/dev/null || cd "$HOME" 2>/dev/null || cd /`,
    // Prepended here rather than via the session env, so the login shell's
    // own PATH survives.
    `export PATH="${binDir}:$PATH"`,
    `export PS1='\\[\\e[1;32m\\]user@bare\\[\\e[0m\\]:\\w\\$ '`
  ].join('; ');
}

// Conversation ids are UUID-ish and arrive over the wire, so they get
// validated rather than escaped — anything unexpected simply doesn't resume.
const SAFE_SESSION_ID = /^[a-zA-Z0-9_-]{1,128}$/;

// Opening prompt for a NEW agent on a card. The card's text is never injected:
// every session gets the factiii-board MCP, so the agent reads it from the
// board. The uuid is named as the `postId` those tools take - a bare id tells
// the agent nothing. Callers validate it with `isCardPostId`, and the prompt
// carries no apostrophes: it is passed inside a single-quoted shell word.
function cardBriefPrompt(postId: string): string {
  return `You are working on a Factiii board card. Its postId is ${postId}. Pass that postId to the factiii-board MCP: get_card to read the card, then card_comments for its discussion. Then start working on it.`;
}

// `auto`: claude's classifier decides, matching the headless pipeline; the user
// is here to answer escalations.
export const CLAUDE_PERMISSION_MODE = `--permission-mode auto`;

/** What a session's Claude launches with, by the role of the person holding
 *  it. The runner's owner takes other sessions' SendMessage; a member's session
 *  refuses it and cannot send it, so what crosses between people goes through
 *  message_session, which checks holders. Variadic --disallowedTools comes
 *  before the next flag so it never swallows a prompt. This prevents mix-ups;
 *  every session runs as one OS user, so it is not a security boundary. */
export const claudeHolderFlags = (role: 'owner' | 'member'): string =>
  role === 'member'
    ? `--settings '{"crossSessionInbound":"refuse"}' --disallowedTools SendMessage`
    : `--settings '{"crossSessionInbound":"accept"}'`;

// First turn when resuming into the terminal: the board UI ran the agent under
// openui-lang, and this is a plain shell.
const RESUME_SEED =
  'You are now in an interactive terminal, not the board UI. Respond in plain text and use your normal tools; do not use openui-lang or component schemas anymore.';

/** What a session's Grok launches with. `--trust` trusts the folder (grok's
 *  own store, ~/.grok/trusted_folders.toml), without which an interactive
 *  Grok holds back the factiii plugin's hooks; claude's secrets allow rules,
 *  which Grok reads in the same syntax, as flags: Grok has no settings file
 *  the runner writes. Grok takes claude's --permission-mode, but not its
 *  --settings (grok 2.0.13). */
const GROK_FLAGS = [
  '--trust',
  ...CLAUDE_SECRETS_RULES.map((rule) => `--allow ${shellQuote(rule)}`),
  CLAUDE_PERMISSION_MODE
].join(' ');

/** A NEW agent with nothing to resume and no card: what a board whose
 *  default is that CLI starts in a new terminal. */
export function newAgentCommand(
  provider: AgentProvider,
  codexFlags: string[] = [],
  claudeFlags = claudeHolderFlags('owner')
): string {
  if (provider === 'codex') {
    return ['codex', ...codexFlags.map(shellQuote)].join(' ');
  }
  if (provider === 'grok') return `grok ${GROK_FLAGS}`;
  return `claude ${claudeFlags} ${CLAUDE_PERMISSION_MODE}`;
}

/** What tmux runs when it CREATES the session. A resume id boots into the
 *  agent; when it exits we fall through to a shell rather than kill the pane.
 *  So does `bootCommand`, the board's default for a new terminal. */
export function terminalInitScript(
  cwd: string,
  binDir: string,
  resumeAgentSessionId?: string,
  provider?: AgentProvider,
  cardPostId?: string,
  codexFlags: string[] = [],
  bootCommand?: string,
  claudeFlags = claudeHolderFlags('owner')
): string {
  const prelude = terminalPrelude(cwd, binDir);
  // The board's Codex access (codex-permissions.ts) rides in codexFlags as
  // shell words. Read from the board's config at every launch, so a reopened
  // or restarted tab gets the same access as the one before it.
  const agent = newAgentCommand(provider ?? 'claude', codexFlags, claudeFlags);
  const shell = `exec bash --norc -i`;
  if (!resumeAgentSessionId || !SAFE_SESSION_ID.test(resumeAgentSessionId)) {
    // No thread to resume. With a card to work from, open a NEW agent pointed
    // at it; else the board's default for a new terminal when the tab was
    // asked to start it (terminalBootCommand); otherwise a plain shell.
    if (!cardPostId) {
      return bootCommand
        ? `${prelude}; ${bootCommand}; ${shell}`
        : `${prelude}; ${shell}`;
    }
    const prompt = cardBriefPrompt(cardPostId);
    return `${prelude}; ${agent} '${prompt}'; ${shell}`;
  }
  // Codex resumes with a subcommand; claude and grok with --resume.
  const resume =
    provider === 'codex'
      ? `${agent} resume ${resumeAgentSessionId} '${RESUME_SEED}'`
      : `${agent} --resume ${resumeAgentSessionId} '${RESUME_SEED}'`;
  return `${prelude}; ${resume}; ${shell}`;
}
