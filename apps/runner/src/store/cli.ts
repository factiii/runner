import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { aiIdentity, opsRunDirOf } from '@shared/all/helpers/board-agent-core/ops-identity';
import type { Command } from 'commander';

import { readAiAccountSettings } from '../aiAccount/settings';
import { runOpsServe } from '../ops/serve';
import { opsHomePaths } from '../ops/settings';
import { CONFIG_DIR } from '../paths';
import type { StoreGrants } from './agentTools';
import { connectStore } from './client';
import { storeRunPaths } from './protocol';
import { runStoreServe } from './serve';

// `factiii-runner store ...` (.specs/ai-account.md "Store service"): the
// store service, run by its LaunchDaemon in the protected account, and the
// person's agent grants over store.sock.

/** Without ops, the person's account also hosts the ops half (secrets and
 *  jobs, plan stage 2c), from this folder in their runner dir. */
export const personOpsHome = (): string => path.join(CONFIG_DIR, 'ops');

export function registerStoreCommands(program: Command): void {
  const store = program.command('store').description('The store service: both runner stores, in your account (or ops), for the AI account');

  store
    .command('serve')
    .description('Serve store.sock (the store LaunchDaemon runs this in the protected account)')
    .option('--owner-uid <uid>', "the person's uid (default: this account's)")
    .option('--with-ops', 'also serve the ops socket from this runner dir (ops off: your account hosts secrets and jobs)')
    .action(async (opts: { ownerUid?: string; withOps?: boolean }) => {
      try {
        const served = [await runStoreServe({ configDir: CONFIG_DIR, personUid: opts.ownerUid ? Number(opts.ownerUid) : undefined })];
        const opsHome = personOpsHome();
        if (opts.withOps) {
          if (fs.existsSync(opsHomePaths(opsHome).config)) {
            served.push(await runOpsServe({ opsHome, runDir: opsRunDirOf(aiIdentity()!.ops, process.platform) }));
          } else {
            console.log(`[store] no ${opsHomePaths(opsHome).config}: the ops socket is not served`);
          }
        }
        const stop = () => void Promise.all(served.map((s) => s.close())).then(() => process.exit(0));
        process.on('SIGTERM', stop);
        process.on('SIGINT', stop);
      } catch (err) {
        console.error(err instanceof Error ? err.message : String(err));
        process.exit(1);
      }
    });

  store
    .command('channel-key')
    .description("Print the store service's store channel keys, for Factiii Desktop to publish to Factiii under your login")
    .option('--json', 'print JSON')
    .action(async (opts: { json?: boolean }) => {
      const id = aiIdentity();
      if (!id || !readAiAccountSettings(CONFIG_DIR, process.platform, id).enabled || os.userInfo().username === id.user) {
        console.error('The store channel key is read by the person, with the AI account on.');
        process.exit(1);
      }
      const paths = storeRunPaths(opsRunDirOf(id.ops, process.platform));
      try {
        const rpc = await connectStore({ socketPath: paths.socket, peerDir: paths.peerDir, token: fs.readFileSync(paths.token, 'utf-8').trim() });
        const keys = (await rpc.call('channel-key')) as { publicKey: string; ticketKey: string };
        rpc.conn.destroy();
        process.stdout.write(opts.json ? `${JSON.stringify(keys)}\n` : `public key ${keys.publicKey}\n`);
      } catch (err) {
        console.error(err instanceof Error ? err.message : String(err));
        process.exit(1);
      }
    });

  store
    .command('grants')
    .description("Show or set which Runner folders a board's agents may search and read")
    .option('--board <slug>', 'the board to set')
    .option('--folder <path...>', 'its folders (none: take its grant away)')
    .option('--json', 'print JSON')
    .action(async (opts: { board?: string; folder?: string[]; json?: boolean }) => {
      const id = aiIdentity();
      if (!id || !readAiAccountSettings(CONFIG_DIR, process.platform, id).enabled || os.userInfo().username === id.user) {
        console.error('Grants are set by the person, with the AI account on.');
        process.exit(1);
      }
      const paths = storeRunPaths(opsRunDirOf(id.ops, process.platform));
      try {
        const rpc = await connectStore({ socketPath: paths.socket, peerDir: paths.peerDir, token: fs.readFileSync(paths.token, 'utf-8').trim() });
        let grants = (await rpc.call('grants-get')) as StoreGrants;
        if (opts.board) {
          grants = { boards: { ...grants.boards, [opts.board]: { folders: opts.folder ?? [] } } };
          grants = (await rpc.call('grants-set', { grants })) as StoreGrants;
        }
        rpc.conn.destroy();
        if (opts.json) process.stdout.write(`${JSON.stringify(grants)}\n`);
        else for (const [slug, g] of Object.entries(grants.boards)) console.log(`${slug}: ${g.folders.join(', ')}`);
      } catch (err) {
        console.error(err instanceof Error ? err.message : String(err));
        process.exit(1);
      }
    });
}
