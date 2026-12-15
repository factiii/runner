import type { CodexAccess } from '../../../domains/electron';
import { MARKETPLACE_NAME, PLUGIN_ID } from '../plugin';
import type { CliAdapter } from './index';

/** Claude's (and Grok's, which takes the same flag) permission mode by the
 *  board's access level. Standard is `auto`: the classifier decides and the
 *  user is here to answer escalations. Full bypasses every prompt, as Codex's
 *  full access does. */
export const permissionModeFor = (access: CodexAccess): string =>
  access === 'full' ? 'bypassPermissions' : 'auto';

export const claudePermissionMode = (access: CodexAccess): string =>
  `--permission-mode ${permissionModeFor(access)}`;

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

export const claude: CliAdapter = {
  homeEnv: 'CLAUDE_CONFIG_DIR',
  defaultHome: '.claude',
  userRulesFile: 'CLAUDE.md',
  linksSkills: true,
  pluginInstall: (root) => [
    `claude plugin marketplace add '${root}'`,
    `claude plugin install ${PLUGIN_ID} --scope user`,
    // claude installs by COPYING the plugin into a cache keyed by its
    // version, and that copy is what loads. Its `install` refuses once
    // something is installed ("already installed"), so without these two an
    // upgrade renders new files into a directory nothing reads again.
    `claude plugin marketplace update ${MARKETPLACE_NAME}`,
    `claude plugin update ${PLUGIN_ID}`
  ],
  // Factiii's session text comes from the plugin's SessionStart hook.
  launch: ({ access, holderRole }) =>
    `claude ${claudeHolderFlags(holderRole)} ${claudePermissionMode(access)}`,
  resume: (id) => `--resume ${id}`
};
