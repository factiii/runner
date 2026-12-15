import { mkdirSync } from 'fs';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';

import { CLIS } from './clis';
import { AGENT_PROVIDERS, type AgentProvider } from './providers';
import { runnerDir } from './runner-dir';

// The runner's own Claude Code, Codex and Grok homes (CLAUDE_CONFIG_DIR,
// CODEX_HOME, GROK_HOME).
//
// Why the runner has its own: the factiii plugin installs at USER scope, and
// in the default homes (~/.claude, ~/.codex, ~/.grok) that loaded it into every session
// the person started on the machine, outside the runner too. In homes of the
// runner's own it loads only in runner sessions. The cost is one sign-in per
// machine inside the runner: the default homes' logins are not shared or
// linked, so the person's own sessions and the runner's stay separate.
//
// One set per runner dir, shared by every board on it (and by the desktop
// app, which uses the same runner dir). A dev runner (FACTIII_RUNNER_DIR) gets
// its own set, like its own Keychain key.

export const CLAUDE_HOME_ENV = CLIS.claude.homeEnv;
export const CODEX_HOME_ENV = CLIS.codex.homeEnv;
export const GROK_HOME_ENV = CLIS.grok.homeEnv;

/** The runner-dir subfolder that holds the homes. */
const AGENT_HOME_DIR = 'agent-home';

export type AgentHomes = Record<AgentProvider, string>;

/** One value per CLI. */
const perCli = (value: (cli: AgentProvider) => string): AgentHomes =>
  Object.fromEntries(
    AGENT_PROVIDERS.map((cli) => [cli, value(cli)])
  ) as AgentHomes;

/** The runner's own homes: `<runnerDir>/agent-home/{claude,codex,grok}`. */
export function agentHomes(env: NodeJS.ProcessEnv = process.env): AgentHomes {
  const base = path.join(runnerDir(env), AGENT_HOME_DIR);
  return perCli((cli) => path.join(base, cli));
}

/** The CLIs' own defaults, used when the vars are not set: `~/.claude`,
 *  `~/.codex` and `~/.grok`. */
export function defaultAgentHomes(home: string = os.homedir()): AgentHomes {
  return perCli((cli) => path.join(home, CLIS[cli].defaultHome));
}

/** The homes a CLI spawned from this env would use. After `applyAgentHomes`
 *  that is the runner's set; the default set is the fallback for a process
 *  that never applied them (a test, a script). Every path that names a CLI's
 *  config dir reads it from here, never from os.homedir(). */
export function cliHomes(
  env: NodeJS.ProcessEnv = process.env,
  home: string = os.homedir()
): AgentHomes {
  const fallback = defaultAgentHomes(home);
  return perCli((cli) => env[CLIS[cli].homeEnv]?.trim() || fallback[cli]);
}

/** claude's global state file, which holds the first-run (onboarding) flag:
 *  `$CLAUDE_CONFIG_DIR/.claude.json` when the var is set, else
 *  `~/.claude.json` beside (not inside) `~/.claude`. Checked against claude
 *  2.1.300, which writes it there with the var set. */
export function claudeJsonPath(
  env: NodeJS.ProcessEnv = process.env,
  home: string = os.homedir()
): string {
  const dir = env[CLAUDE_HOME_ENV]?.trim();
  return dir ? path.join(dir, '.claude.json') : path.join(home, '.claude.json');
}

/** The vars, for an env a session gets (`stateEnv`), from this process's
 *  env. Empty when they were never applied, so a test or a script that did
 *  not call `applyAgentHomes` hands its children nothing new. */
export function agentHomeEnv(
  env: NodeJS.ProcessEnv = process.env
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const { homeEnv } of Object.values(CLIS)) {
    const dir = env[homeEnv]?.trim();
    if (dir) out[homeEnv] = dir;
  }
  return out;
}

/**
 * Create the runner's homes (0700) and point this process's env at them.
 *
 * Called once, first thing, by the runner CLI and the desktop main process:
 * every path to a CLI (`target.sh`, `target.spawn`, the tmux server, sign-in,
 * sign-in checks, the plugin and rules lanes) inherits process.env, so setting
 * it here, before anything spawns, covers all of them.
 *
 * A value the person already set in the runner's own environment is
 * OVERRIDDEN, not kept: the runner's home must be its own. Kept, a
 * CLAUDE_CONFIG_DIR exported for the person's own sessions would bring the
 * plugin back into them, which is what this exists to stop.
 */
export function applyAgentHomes(
  env: NodeJS.ProcessEnv = process.env
): AgentHomes {
  const homes = agentHomes(env);
  for (const dir of Object.values(homes)) {
    // Best effort: a home that cannot be made fails at the CLI's first use
    // with its own message, which beats a runner that will not start.
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
    } catch {
      // See above.
    }
  }
  for (const cli of AGENT_PROVIDERS) env[CLIS[cli].homeEnv] = homes[cli];
  return homes;
}

/**
 * Link the person's own files into each CLI's home, so every CLI reads the
 * same ones: `~/.agents/AGENTS.md` as the CLI's user rules file (CLAUDE.md or
 * AGENTS.md, `userRulesFile`), and `~/.agents/skills` as its `skills` where
 * the CLI does not read that folder itself (`linksSkills`).
 *
 * Only where nothing is: a file, a folder or a link already there is the
 * person's choice and stays. A source that does not exist yet is skipped, so
 * no CLI is handed a dangling link; the next ensure links it once it exists.
 * Runs on every ensure (space-core provisionPluginLane).
 */
export async function linkPersonFiles(
  homes: AgentHomes = cliHomes(),
  home: string = os.homedir()
): Promise<void> {
  const rules = path.join(home, '.agents', 'AGENTS.md');
  const skills = path.join(home, '.agents', 'skills');
  const link = async (source: string, linkPath: string): Promise<void> => {
    if (!(await fs.stat(source).catch(() => null))) return;
    if (await fs.lstat(linkPath).catch(() => null)) return;
    await fs.mkdir(path.dirname(linkPath), { recursive: true });
    await fs.symlink(source, linkPath).catch(() => undefined);
  };
  for (const cli of AGENT_PROVIDERS) {
    const { userRulesFile, linksSkills } = CLIS[cli];
    await link(rules, path.join(homes[cli], userRulesFile));
    if (linksSkills) await link(skills, path.join(homes[cli], 'skills'));
  }
}
