import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import type { BoardAgentAction } from '@shared/all/domains/electron';
import { aiIdentity, opsRunDirOf } from '@shared/all/helpers/board-agent-core/ops-identity';
import {
  type ChannelTransport,
  parseVouchedScope,
  relaySecretsRefusal,
  STORE_ACTIONS,
  type VouchedScope
} from '@shared/all/helpers/board-agent-core/runner-access';

import type { JobHandle, StartJob } from '../activity/registry';
import { challengePeerCheck, type PeerCheck } from '../ops/peer';
import { assertRunDir } from '../ops/serve';
import { createApi } from '../remote/api';
import type { AskEngines } from '../vault/ask';
import { machineAskEngines } from '../vault/askEngines';
import type { CategorizeEngines } from '../vault/categorize';
import { machineCategorizeEngines } from '../vault/categorizeEngine';
import { createDaemonVault, type DaemonVault } from '../vault/daemonVault';
import { type Embedder, vaultEmbedder } from '../vault/embedder';
import type { RunnerOneDriveToken } from '../vault/oneDrive';
import { callStoreTool, readGrants, writeGrants } from './agentTools';
import { createStoreChannel } from './channel';
import type { StoreToolContext } from '@shared/all/helpers/board-agent-core/store-tools';
import { REFUSED_OWNER, storeRunPaths } from './protocol';
import { type StoreConnection, startStoreServer } from './server';

// `factiii-runner store serve` (.specs/ai-account.md "Store service"): both
// runner stores, in the protected account (ops when on, else the person's),
// behind store.sock in the ops run dir. Today's createDaemonVault, on this
// account's runner dir, unchanged; the runner in the AI account reaches it
// only through the socket (client.ts). Everything is checked again here: the
// relay refusal on the forwarded transport, the action set, and the store's
// own rules (owner-only, the Vault's Ollama-only engines) inside
// createDaemonVault.

const NO_RUNNER = 'The runner in the AI account is not connected to the store service.';
const OWNER_FILE = 'store-service.json';

/** The Factiii account whose stores these are: pinned by the first runner
 *  that connects, so a runner paired to someone else cannot open them. */
function pinOwner(dir: string, claimed: string | null | undefined): string {
  const file = path.join(dir, OWNER_FILE);
  let pinned: string | null = null;
  try {
    pinned = (JSON.parse(fs.readFileSync(file, 'utf-8')) as { ownerUserId?: string }).ownerUserId ?? null;
  } catch {
    // First connect.
  }
  if (!claimed) throw new Error('A runner must be paired before it opens the stores.');
  if (pinned && pinned !== claimed) throw new Error(REFUSED_OWNER);
  if (!pinned) fs.writeFileSync(file, `${JSON.stringify({ ownerUserId: claimed })}\n`, { mode: 0o600 });
  return claimed;
}

const storeToolContext = (raw: unknown): StoreToolContext => {
  const c = (raw ?? {}) as Record<string, unknown>;
  return { board: typeof c.board === 'string' ? c.board : '', session: typeof c.session === 'string' ? c.session : '', verified: c.verified === true };
};

/** Where and as whom the service runs, and for the tests what stands in
 *  for this machine (the peer check, Ollama, the embedder). */
export type StoreServiceOptions = {
  configDir: string;
  socketPath: string;
  token: string;
  peer: PeerCheck;
  runnerUid: number;
  personUid: number;
  localAsk?: AskEngines;
  localCategorize?: CategorizeEngines;
  embedder?: Embedder;
  log?: (line: string) => void;
};

/** `store serve` as the LaunchDaemon runs it: the ops run dir, checked, a
 *  fresh token, the AI account's uid and the person's. */
/** A forwarded store action, checked again here whatever the runner
 *  checked: the relay refusal on its transport, the action set, the scope. */
export function checkedAction(p: Record<string, unknown>): { action: BoardAgentAction; payload: unknown; scope: VouchedScope } {
  const action = p.action as BoardAgentAction;
  const transport: ChannelTransport = p.transport === 'webrtc' ? 'webrtc' : 'socket';
  const refusal = relaySecretsRefusal(transport, action, p.payload);
  if (refusal) throw new Error(refusal);
  if (!STORE_ACTIONS.has(action)) throw new Error(`${String(action)} is not a store action.`);
  const scope = parseVouchedScope(p.scope);
  if (!scope) throw new Error('No scope the store service can act on.');
  return { action, payload: p.payload, scope };
}

export async function runStoreServe(opts: { configDir: string; personUid?: number }): Promise<{ close: () => Promise<void> }> {
  const id = aiIdentity();
  if (!id) throw new Error('store serve belongs to a runner with an AI account (Factiii or Factiii Dev).');
  const runDir = opsRunDirOf(id.ops, process.platform);
  assertRunDir(runDir);
  const paths = storeRunPaths(runDir);
  const runnerUid = Number(execFileSync('id', ['-u', id.user], { encoding: 'utf-8' }).trim());
  const personUid = opts.personUid ?? process.getuid!();
  const token = randomBytes(32).toString('hex');
  fs.writeFileSync(`${paths.token}.tmp`, `${token}\n`, { mode: 0o640 });
  fs.renameSync(`${paths.token}.tmp`, paths.token);
  // The LaunchDaemon's umask (077) took the group's read off the mode above.
  fs.chmodSync(paths.token, 0o640);
  return startStoreService({
    configDir: opts.configDir,
    socketPath: paths.socket,
    token,
    peer: challengePeerCheck({ peerDir: paths.peerDir, allowedUids: new Set([runnerUid, personUid]) }),
    runnerUid,
    personUid
  });
}

export async function startStoreService(opts: StoreServiceOptions): Promise<{ close: () => Promise<void> }> {
  const log = opts.log ?? ((line: string) => console.log(`[store] ${line}`));
  const { runnerUid, personUid } = opts;

  /** The connected runner, for the calls back. The latest wins. */
  let runner: StoreConnection | null = null;
  const back = (method: string, params?: unknown, more?: Parameters<StoreConnection['rpc']['call']>[2]) => {
    if (!runner || runner.rpc.closed) return Promise.reject(new Error(NO_RUNNER));
    return runner.rpc.call(method, params, more);
  };
  const notify = (method: string, params?: unknown) => {
    if (runner && !runner.rpc.closed) runner.rpc.notify(method, params);
  };

  // Ollama and the embedder here; the CLIs where their sign-ins are.
  const local = opts.localAsk ?? machineAskEngines();
  const askEngines: AskEngines = {
    ...local,
    clis: async () => (await back('clis')) as Awaited<ReturnType<AskEngines['clis']>>,
    signedIn: async (cli) => (await back('signed-in', { cli })) === true,
    cli: async (engine, prompt, vault, onText, settings, signal) =>
      (await back('cli-ask', { engine, prompt, vault, settings }, { onProgress: onText, signal })) as string
  };
  const localCategorize = opts.localCategorize ?? machineCategorizeEngines(askEngines);
  const categorizeEngines: CategorizeEngines = {
    models: localCategorize.models,
    ask: async (engine, model, system, prompt, signal) =>
      engine === 'ollama'
        ? localCategorize.ask(engine, model, system, prompt, signal)
        : ((await back('cli-json', { engine, model, system, prompt }, { signal })) as string)
  };
  let jobSeq = 0;
  const startJob: StartJob = (input) => {
    const jobId = `s${++jobSeq}`;
    notify('job', { op: 'start', id: jobId, input });
    const op = (name: string) => (...args: unknown[]) => notify('job', { op: name, id: jobId, args });
    return { id: jobId, log: op('log'), setEngine: op('setEngine'), setItems: op('setItems'), setProgress: op('setProgress'), end: op('end') } as JobHandle;
  };

  let vault: DaemonVault | null = null;
  let owner = '';
  let serverUrl = '';
  const open = (ownerUserId: string): DaemonVault => {
    if (vault) return vault;
    owner = ownerUserId;
    vault = createDaemonVault(
      opts.configDir,
      ownerUserId,
      (members) => notify('members-changed', { members }),
      opts.embedder ?? vaultEmbedder(opts.configDir, 10 * 60_000),
      askEngines,
      categorizeEngines,
      {
        onEngagementPush: () => notify('engagement-push'),
        startJob,
        fetchTagChanges: (after) => createApi({ serverUrl }).query('autoTag.changes', { after }),
        fetchOneDriveToken: async () => (await back('onedrive-token')) as RunnerOneDriveToken
      }
    );
    void vault.load().catch((err: unknown) => log(`could not read who is let in: ${err instanceof Error ? err.message : String(err)}`));
    return vault;
  };

  // Sealed device calls (channel.ts): run with the ticket's scope, never the
  // forwarded one.
  const channel = createStoreChannel({
    configDir: opts.configDir,
    ownerUserId: () => owner,
    run: (action, payload, scope) => vault!.handle(action, payload, scope)
  });

  const server = await startStoreServer({
    socketPath: opts.socketPath,
    peer: opts.peer,
    token: opts.token,
    runnerUid,
    personUid,
    log,
    onConnect: (conn) => {
      if (conn.kind !== 'runner') return;
      open(pinOwner(opts.configDir, conn.hello.ownerUserId));
      if (typeof conn.hello.serverUrl === 'string') serverUrl = conn.hello.serverUrl;
      runner = conn;
      log(`runner connected (uid ${conn.uid})`);
    },
    handle: async (conn, method, params) => {
      const p = (params ?? {}) as Record<string, unknown>;
      if (conn.kind === 'person') {
        if (method === 'grants-get') return readGrants(opts.configDir);
        if (method === 'channel-key') return channel.published();
        log(`grants set by uid ${conn.uid}`);
        return writeGrants(opts.configDir, p.grants);
      }
      const v = vault!;
      switch (method) {
        case 'action': {
          const { action, payload, scope } = checkedAction(p);
          if (action === 'storeSealed') return channel.handle(payload);
          return v.handle(action, payload, scope);
        }
        case 'members':
          return v.members();
        case 'ingest':
          return v.ingest();
        case 'findings':
          return v.findings();
        case 'close':
          return v.close();
        case 'agent':
          return callStoreTool({
            store: v.runnerStore(),
            ownerUserId: owner,
            grants: readGrants(opts.configDir),
            tool: String(p.tool),
            args: (p.args ?? {}) as Record<string, unknown>,
            ctx: storeToolContext(p.ctx)
          });
        default:
          throw new Error(`No store call named ${method}.`);
      }
    }
  });
  log(`store.sock up at ${opts.socketPath} for uids ${runnerUid} (runner) and ${personUid} (you), stores in ${opts.configDir}`);
  return {
    close: async () => {
      await server.close();
      await vault?.close();
    }
  };
}
