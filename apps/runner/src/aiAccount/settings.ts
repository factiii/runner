import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  AI_ACCOUNT_FILE,
  AI_ACCOUNT_OFF,
  type AiAccountSettings,
  aiAccountSettingsText,
  parseAiAccountSettings
} from '@shared/all/helpers/board-agent-core/ai-account';
import { aiIdentity, type AiIdentity, aiRunDirOf } from '@shared/all/helpers/board-agent-core/ops-identity';

import { readDevVmSettings } from '../devVm/settings';

// The AI account setting (.specs/ai-account.md): `ai-account.json` in the
// runner dir, `{ "enabled": false }` (its shape: shared/all
// board-agent-core/ai-account.ts). OFF unless the file says otherwise, and
// only on a Mac (Linux later, Windows never). Read at start; changing it
// takes a restart.
//
// Two copies: the person's runner dir (Factiii Desktop reads it to reach the
// runner over `desktop.sock` instead of running it), and the AI account's own
// (the setup script writes it with the person's uid, the one peer
// `desktop.sock` takes). Every writer, the admin scripts included, writes
// aiAccountSettingsText.

/** The setting as this runner should use it. Anything unreadable is OFF, and
 *  so is a runner with no AI identity (a second runner that is not Dev). */
export function readAiAccountSettings(
  configDir: string,
  platform: NodeJS.Platform = process.platform,
  id: AiIdentity | null = aiIdentity()
): AiAccountSettings {
  if (platform !== 'darwin' || !id) return AI_ACCOUNT_OFF;
  try {
    return parseAiAccountSettings(fs.readFileSync(path.join(configDir, AI_ACCOUNT_FILE), 'utf-8'));
  } catch {
    return AI_ACCOUNT_OFF;
  }
}

export function writeAiAccountSettings(configDir: string, settings: AiAccountSettings): void {
  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(path.join(configDir, AI_ACCOUNT_FILE), aiAccountSettingsText(settings), { mode: 0o600 });
}

/** The same write in an admin script, as root: `dir` is a shell word (a
 *  checked path or a quoted variable), `owner` what chown takes. */
export function aiAccountSettingsShell(dir: string, settings: AiAccountSettings, owner: string): string {
  const file = `${dir}/${AI_ACCOUNT_FILE}`;
  return [`cat > ${file} <<'AIACCOUNT'`, `${aiAccountSettingsText(settings)}AIACCOUNT`, `chown ${owner} ${file}`, `chmod 0600 ${file}`].join('\n');
}

/** The sentence a runner stops with when the AI account is on and it should
 *  not run here, or null: beside the dev VM (each is its own wall, together
 *  undefined), or started as the person, whose runner now lives in the AI
 *  account. */
export function aiAccountRefusal(
  configDir: string,
  platform: NodeJS.Platform = process.platform,
  id: AiIdentity | null = aiIdentity(),
  username: string = os.userInfo().username
): string | null {
  if (!id || !readAiAccountSettings(configDir, platform, id).enabled) return null;
  if (readDevVmSettings(configDir, platform).enabled) {
    return `The AI account (${AI_ACCOUNT_FILE}) and the dev VM (devvm.json) are both on and a runner runs with one: run "factiii-runner ai-account off" or "factiii-runner devvm off".`;
  }
  if (username !== id.user) {
    return `This runner runs in the AI account ${id.user} (${AI_ACCOUNT_FILE}), not as ${username}. Factiii Desktop starts it there; "factiii-runner ai-account off" brings it back to this account.`;
  }
  return null;
}

/** Everything under the AI account's run dir, by name. */
export function aiRunPaths(id: AiIdentity): { runDir: string; socket: string; peerDir: string; token: string } {
  const runDir = aiRunDirOf(id);
  return {
    runDir,
    socket: path.join(runDir, 'desktop.sock'),
    peerDir: path.join(runDir, 'peer'),
    token: path.join(runDir, 'desktop.token')
  };
}
