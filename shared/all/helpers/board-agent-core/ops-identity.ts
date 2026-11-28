import os from 'os';
import path from 'path';

import { defaultRunnerDir, runnerDir } from './runner-dir';

// Who the ops user is (.specs/ops-user.md), derived in this one place. The
// real runner's names must never change: a Mac's live user, daemon and stores
// carry them. Factiii Dev gets a separate set that matches none of the real
// one's globs (`com.factiii.ops.*`, `factiii-ops-*`), so neither teardown can
// reach the other.

export type OpsIdentity = {
  user: string;
  /** Who may reach the socket. */
  group: string;
  label: string;
  realName: string;
  groupRealName: string;
  /** Inclusive; the setup script takes the first id free for users and groups. */
  firstId: number;
  lastId: number;
  /** The only identity with an SSH key for production. */
  prodSsh: boolean;
};

export const PROD_OPS: OpsIdentity = {
  user: 'factiii-ops',
  group: 'factiii',
  label: 'com.factiii.ops',
  realName: 'Factiii Ops',
  groupRealName: 'Factiii runner',
  firstId: 461,
  lastId: 499,
  prodSsh: true
};

export const DEV_OPS: OpsIdentity = {
  user: 'factiii-dev-ops',
  group: 'factiii-dev',
  label: 'com.factiii.dev-ops',
  realName: 'Factiii Dev Ops',
  groupRealName: 'Factiii Dev runner',
  firstId: 431,
  lastId: 460,
  prodSsh: false
};

/** Factiii Dev's runner folder (package-dev.mjs). */
export const devRunnerDir = (): string =>
  path.join(os.homedir(), '.factiii-runner-dev');

/** `factiii-runner` on a Factiii Dev session's PATH: Dev's own command, or a
 *  clear failure, never the real runner's global package behind it. */
export const DEV_RUNNER_WRAPPER = `#!/bin/sh
shim="$HOME/.factiii-desktop-dev/bin/factiii-runner"
[ -x "$shim" ] || { echo "Factiii Dev's runner command is missing. Open Factiii Dev once." >&2; exit 127; }
exec "$shim" "$@"
`;

/** The only bundle Factiii Dev's ops scripts may chown. */
export const DEV_APP_NAME = 'Factiii Dev.app';

/** This process's identity: the ops user's own, else by runner folder. Null
 *  for any other second runner, which has no ops user. */
export function opsIdentity(
  env: NodeJS.ProcessEnv = process.env,
  username: string = os.userInfo().username
): OpsIdentity | null {
  if (username === DEV_OPS.user) return DEV_OPS;
  if (username === PROD_OPS.user) return PROD_OPS;
  const dir = runnerDir(env);
  if (dir === defaultRunnerDir()) return PROD_OPS;
  return dir === devRunnerDir() ? DEV_OPS : null;
}

export function opsHomeOf(id: OpsIdentity, platform: NodeJS.Platform): string {
  if (platform === 'linux') return `/var/lib/${id.user}`;
  if (platform === 'win32') {
    return id === PROD_OPS ? 'C:\\ProgramData\\Factiii\\ops' : 'C:\\ProgramData\\Factiii\\dev-ops';
  }
  return `/private/var/${id.user}`;
}

export function opsRunDirOf(id: OpsIdentity, platform: NodeJS.Platform): string {
  if (platform === 'linux') return `/run/${id.user}`;
  if (platform === 'win32') return `\\\\.\\pipe\\${id.user}`;
  return `/private/var/${id.user}-run`;
}

/** Why a privileged script may not be written for these targets, or null.
 *  The real identity keeps its flags as they were. Dev takes only its own
 *  home, run dir and app, and a plain user name, so no flag can aim root at
 *  the real ops user. */
export function opsTargetRefusal(
  id: OpsIdentity,
  targets: { home: string; run: string; user: string; app?: string },
  platform: NodeJS.Platform
): string | null {
  if (id === PROD_OPS) return null;
  if (targets.home !== opsHomeOf(id, platform)) return `Not ${id.user}'s home: ${targets.home}`;
  if (targets.run !== opsRunDirOf(id, platform)) return `Not ${id.user}'s run dir: ${targets.run}`;
  if (!/^[A-Za-z_][A-Za-z0-9_.-]*$/.test(targets.user) || targets.user === PROD_OPS.user) {
    return `Not a user this script may name: ${targets.user}`;
  }
  if (targets.app !== undefined && path.basename(targets.app) !== DEV_APP_NAME) {
    return `Not Factiii Dev's app: ${targets.app}`;
  }
  return null;
}
