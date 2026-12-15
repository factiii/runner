import fs from 'node:fs';
import path from 'node:path';

import {
  opsHomeOf,
  opsIdentity,
  type OpsIdentity,
  opsRunDirOf,
  PROD_OPS
} from '@shared/all/helpers/board-agent-core/ops-identity';
import { z } from 'zod';

import { readDevVmSettings } from '../devVm/settings';

// The runner's ops-user setting (.specs/ops-user.md): `ops.json` in the
// runner dir, `{ "enabled": false, "runDir": "/private/var/factiii-ops-run" }`.
// OFF unless the file says otherwise. Read at daemon start; changing it takes
// a restart. macOS and Linux only: Windows' named pipe is not built yet, so
// there the setting always reads off.

export const OPS_FILE = 'ops.json';
export const OPS_USER = PROD_OPS.user;
/** The group the normal user is in, which may reach the socket. */
export const OPS_GROUP = PROD_OPS.group;

/** The ops user's home: the stores, the clones, the servers. 0700. */
export function defaultOpsHome(
  platform: NodeJS.Platform = process.platform,
  id: OpsIdentity = opsIdentity() ?? PROD_OPS
): string {
  return opsHomeOf(id, platform);
}

/** The socket's dir, group-readable by the identity's group. 0750. */
export function defaultRunDir(
  platform: NodeJS.Platform = process.platform,
  id: OpsIdentity = opsIdentity() ?? PROD_OPS
): string {
  return opsRunDirOf(id, platform);
}

const settingsSchema = z.object({
  enabled: z.boolean().catch(false),
  runDir: z.string().min(1).catch(defaultRunDir(process.platform, PROD_OPS))
});

export type OpsSettings = z.infer<typeof settingsSchema>;

export const OPS_OFF: OpsSettings = {
  enabled: false,
  runDir: defaultRunDir(process.platform, PROD_OPS)
};

/** The setting as this runner should use it. Anything unreadable is OFF. */
export function readOpsSettings(
  configDir: string,
  platform: NodeJS.Platform = process.platform
): OpsSettings {
  if (platform !== 'darwin' && platform !== 'linux') return OPS_OFF;
  // A second runner with no ops identity has none to be on.
  const id = opsIdentity();
  if (!id) return OPS_OFF;
  // Dev's run dir is its identity's whatever the file says, so an edited
  // ops.json cannot point it at the real ops socket.
  const off = id === PROD_OPS ? OPS_OFF : { enabled: false, runDir: opsRunDirOf(id, platform) };
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(path.join(configDir, OPS_FILE), 'utf-8'));
  } catch {
    return off;
  }
  const parsed = settingsSchema.safeParse(raw);
  if (!parsed.success) return off;
  return id === PROD_OPS ? parsed.data : { enabled: parsed.data.enabled, runDir: off.runDir };
}

export function writeOpsSettings(configDir: string, settings: OpsSettings): void {
  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(
    path.join(configDir, OPS_FILE),
    `${JSON.stringify(settingsSchema.parse(settings), null, 2)}\n`,
    { mode: 0o600 }
  );
}

/** The one sentence a runner stops with when the ops user and the dev VM are
 *  both on (.specs/ops-user.md "Modes"), or null. Each puts its own wall
 *  between sessions and secrets, and the two together are not defined. */
export function bothOnRefusal(
  configDir: string,
  platform: NodeJS.Platform = process.platform
): string | null {
  return readOpsSettings(configDir, platform).enabled &&
    readDevVmSettings(configDir, platform).enabled
    ? `The ops user (${OPS_FILE}) and the dev VM (devvm.json) are both on and a runner runs with one: run "factiii-runner ops off" or "factiii-runner devvm off".`
    : null;
}

/** What `factiii-runner setup` does about the ops user (.specs/ops-user.md
 *  "Modes"): offer it, with yes as the default answer, on a Mac or Linux
 *  runner that has neither wall on and no board yet. A runner with boards
 *  keeps its stores in this user and moves them with Factiii Desktop's
 *  "Set up this computer" ('boards'); everything else is not asked (null). */
export function opsSetupOffer(
  configDir: string,
  boards: number,
  platform: NodeJS.Platform = process.platform
): 'offer' | 'boards' | null {
  if (platform !== 'darwin' && platform !== 'linux') return null;
  if (!opsIdentity()) return null;
  if (readOpsSettings(configDir, platform).enabled) return null;
  if (readDevVmSettings(configDir, platform).enabled) return null;
  return boards === 0 ? 'offer' : 'boards';
}

/** Everything under the run dir, by name. */
export function opsRunPaths(runDir: string): {
  socket: string;
  peerDir: string;
  tokensDir: string;
  token: (slug: string) => string;
} {
  const tokensDir = path.join(runDir, 'boards');
  return {
    socket: path.join(runDir, 'ops.sock'),
    peerDir: path.join(runDir, 'peer'),
    tokensDir,
    token: (slug) => path.join(tokensDir, `${slug}.token`)
  };
}

/** Everything under the ops home, by name. */
export function opsHomePaths(opsHome: string): {
  config: string;
  board: (slug: string) => string;
  githubToken: (slug: string) => string;
  repos: string;
  servers: string;
} {
  return {
    config: path.join(opsHome, 'ops-config.json'),
    board: (slug) => path.join(opsHome, 'boards', slug),
    githubToken: (slug) => path.join(opsHome, 'boards', slug, 'github-token'),
    repos: path.join(opsHome, 'repos'),
    servers: path.join(opsHome, 'servers')
  };
}
