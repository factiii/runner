import {
  CODEX_MEMBER_CONFIG,
  codexPermissionArgs,
  shellQuote
} from '../codex-permissions';
import { PLUGIN_ID } from '../plugin';
import type { CliAdapter } from './index';

export const codex: CliAdapter = {
  homeEnv: 'CODEX_HOME',
  defaultHome: '.codex',
  userRulesFile: 'AGENTS.md',
  // Codex reads `.agents/skills` natively inside a repo, but that scan runs
  // from the cwd up to the repo root and never reaches `~/.agents/skills`.
  linksSkills: true,
  pluginInstall: (root) => [
    `codex plugin marketplace add '${root}'`,
    // Codex needs no update step: its `add` re-installs from a local
    // marketplace.
    `codex plugin add ${PLUGIN_ID}`
  ],
  // Factiii's session text comes from the plugin's SessionStart hook, once
  // the user trusts it in `/hooks`.
  launch: ({ access, holderRole, paths }) =>
    [
      'codex',
      ...[
        ...codexPermissionArgs({ level: access, interactive: true, paths }),
        ...(holderRole === 'member' ? ['-c', CODEX_MEMBER_CONFIG] : [])
      ].map(shellQuote)
    ].join(' '),
  // Codex resumes with a subcommand.
  resume: (id) => `resume ${id}`
};
