import { shellQuote } from '../codex-permissions';
import { SESSION_CONTEXT_BIN } from '../plugin';
import { CLAUDE_SECRETS_RULES } from '../secrets-permission';
import { claudePermissionMode } from './claude';
import type { CliAdapter } from './index';

/** What a session's Grok launches with. `--rules` carries Factiii's session
 *  text: Grok reads a SessionStart hook's output as a message for the user,
 *  never the model (grok 2.0.13, docs 10-hooks "Passive Hooks"), so the hook
 *  that tells Claude and Codex cannot tell Grok. The script is the same one,
 *  staged on the session's PATH (space-core provisionBinLane). `--trust`
 *  trusts the folder (grok's own store, ~/.grok/trusted_folders.toml),
 *  without which an interactive Grok holds back the factiii plugin's hooks
 *  and the repo's AGENTS.md; claude's secrets allow rules, which Grok reads
 *  in the same syntax, as flags: Grok has no settings file the runner writes.
 *  Grok takes claude's --permission-mode, but not its --settings. */
const GROK_FLAGS = [
  `--rules "$(${SESSION_CONTEXT_BIN} 2>/dev/null)"`,
  '--trust',
  ...CLAUDE_SECRETS_RULES.map((rule) => `--allow ${shellQuote(rule)}`)
].join(' ');

/** Grok's own hook file: StopCancelled reports the tab idle, through the
 *  plugin's report-state.sh in the rendered copy. */
const GROK_STATE_HOOKS = (root: string) =>
  JSON.stringify({
    hooks: {
      StopCancelled: [
        {
          hooks: [
            {
              type: 'command',
              command: `"${root}/factiii/bin/report-state.sh" idle`,
              timeout: 5
            }
          ]
        }
      ]
    }
  });

export const grok: CliAdapter = {
  homeEnv: 'GROK_HOME',
  defaultHome: '.grok',
  // Grok reads `$GROK_HOME/AGENTS.md` as a global rule (`grok inspect`).
  userRulesFile: 'AGENTS.md',
  // Grok lists `~/.agents/skills` itself (docs 08-skills).
  linksSkills: false,
  // Grok COPIES a local plugin into `$GROK_HOME/installed-plugins/`, refuses
  // a second install, and its `plugin update` says "already live" without
  // copying (grok 2.0.13). So a copy whose manifest (it carries the runner's
  // version) differs from the rendered one is removed and installed again.
  // --trust: its hooks and MCP server stay off until the plugin is trusted.
  pluginInstall: (root) => [
    // Compared with cat, not cmp: a machine without diffutils (Vercel's build
    // image) has no cmp and would reinstall every time.
    `[ "$(cat "\${GROK_HOME:-$HOME/.grok}"/installed-plugins/factiii-*/.claude-plugin/plugin.json 2>/dev/null)" = "$(cat '${root}/factiii/.claude-plugin/plugin.json')" ] || { grok plugin uninstall factiii >/dev/null 2>&1; grok plugin install '${root}/factiii' --trust; }`,
    // A turn Grok ends without finishing (an interrupt, a declined prompt)
    // fires StopCancelled, not Stop, and the plugin's hooks.json cannot name
    // it: Claude and Codex read that file too. So Grok's own hooks folder
    // gets it, else its tab would read "working" until its next turn.
    `mkdir -p "\${GROK_HOME:-$HOME/.grok}/hooks" && printf '%s' '${GROK_STATE_HOOKS(root)}' > "\${GROK_HOME:-$HOME/.grok}/hooks/factiii-state.json"`
  ],
  // No holder flags: Grok gives its model no tool that reaches another
  // session (grok 2.0.13), so a member's Grok, like a member's Claude, can
  // reach another person's session only through message_session.
  launch: ({ access }) => `grok ${GROK_FLAGS} ${claudePermissionMode(access)}`,
  resume: (id) => `--resume ${id}`
};
