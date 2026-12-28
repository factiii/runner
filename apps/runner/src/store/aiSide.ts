import fs from 'node:fs';
import os from 'node:os';

import { aiIdentity, opsRunDirOf } from '@shared/all/helpers/board-agent-core/ops-identity';

import { readAiAccountSettings } from '../aiAccount/settings';
import { CONFIG_DIR } from '../paths';
import { storeRunPaths } from './protocol';

/** Where the runner in the AI account reaches its stores: store.sock in the
 *  ops run dir, whoever hosts it (ops, or the person when ops is off). Null
 *  when this runner keeps its stores itself (no AI account, or not running
 *  as it). The token is read at each connect: the service mints one at each
 *  start. */
export function aiAccountStoreSocket(): { socketPath: string; peerDir: string; token: () => string } | null {
  const id = aiIdentity();
  if (!id || os.userInfo().username !== id.user || !readAiAccountSettings(CONFIG_DIR, process.platform, id).enabled) return null;
  const paths = storeRunPaths(opsRunDirOf(id.ops, process.platform));
  return {
    socketPath: paths.socket,
    peerDir: paths.peerDir,
    token: () => {
      try {
        return fs.readFileSync(paths.token, 'utf-8').trim();
      } catch {
        return '';
      }
    }
  };
}
