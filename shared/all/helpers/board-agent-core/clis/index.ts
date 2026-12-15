import type { AgentProvider, CodexAccess } from '../../../domains/electron';
import type { SpacePaths } from '../spacePaths';
import { claude } from './claude';
import { codex } from './codex';
import { grok } from './grok';

// One adapter per AI CLI, all with the same shape: the runner code around them
// asks "how does this CLI do X" here and never branches on the CLI itself.
// Every session gets the same rule chain, each CLI by its own mechanism:
// Factiii's session text (session-context.sh), then the person's
// ~/.agents/AGENTS.md (linked into each home as `userRulesFile`), then the
// repo's CLAUDE.md / AGENTS.md, which each CLI reads itself. The inner one
// wins, as Factiii's text says. See .specs/runner.md "Runner agent homes".

/** What a launch varies by: the board's settings for this session. Each CLI
 *  turns them into its own flags. */
export type LaunchInput = {
  /** The board's access level, one setting for all three CLIs
   *  (codex-permissions.ts): standard asks or sandboxes, full bypasses. */
  access: CodexAccess;
  /** Who holds the session (holderFlags). */
  holderRole: 'owner' | 'member';
  /** The session's folders, which Codex's standard sandbox may write. */
  paths?: SpacePaths;
};

export type CliAdapter = {
  /** The env var that names the CLI's config home. */
  homeEnv: string;
  /** That home's default folder under `~`, when the var is not set. */
  defaultHome: string;
  /** The person's own rules file in that home (the CLI reads it in every
   *  folder). The runner links it to `~/.agents/AGENTS.md`. */
  userRulesFile: string;
  /** Whether the home needs a `skills` link to `~/.agents/skills`. Grok
   *  reads `~/.agents/skills` itself. */
  linksSkills: boolean;
  /** Shell steps that install the factiii plugin (hooks, skills, board MCP)
   *  from the rendered marketplace root, or bring it up to date. Each step
   *  may fail; the caller joins them with `|| true`. */
  pluginInstall: (root: string) => string[];
  /** The command that opens a new interactive session, Factiii's session
   *  text included (a hook for Claude and Codex, a flag for Grok). */
  launch: (input: LaunchInput) => string;
  /** What follows `launch` to resume conversation `id` instead. */
  resume: (id: string) => string;
};

export const CLIS: Record<AgentProvider, CliAdapter> = { claude, codex, grok };
