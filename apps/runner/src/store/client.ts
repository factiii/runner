import net from 'node:net';

import type { BoardAgentAction, RunnerVaultIngest } from '@shared/all/domains/electron';
import type { ChannelTransport, VouchedScope } from '@shared/all/helpers/board-agent-core/runner-access';

import type { JobHandle, StartJob } from '../activity/registry';
import { answerChallenge } from '../ops/peer';
import type { FindingsJobOutcome } from '../vault/findingsJob';
import type { DaemonVault, DaemonVaultOptions } from '../vault/daemonVault';
import type { AskEngines } from '../vault/ask';
import type { CategorizeEngines } from '../vault/categorize';
import { type OnCall, readLines, rpcPeer, type RpcPeer, STORE_UNREACHABLE } from './protocol';
import type { AgentStoreCall } from '@shared/all/helpers/board-agent-core/store-tools';

// The client end of store.sock (protocol.ts): the person's one-off calls,
// and `remoteDaemonVault`, the runner's stores when the runner lives in the
// AI account. It is the DaemonVault the daemon already calls, over the
// socket, with no fallback: the service down means each call fails with
// STORE_UNREACHABLE, and the AI account never opens a store itself.

export type StoreSocket = { socketPath: string; peerDir: string; token: string };

/** Open one connection through the handshake. */
export function connectStore(
  sock: StoreSocket & { ownerUserId?: string | null; serverUrl?: string; onCall?: OnCall; unreachable?: string },
  answer: (peerDir: string, nonce: string) => Promise<void> = answerChallenge
): Promise<RpcPeer & { conn: net.Socket }> {
  const unreachable = sock.unreachable ?? STORE_UNREACHABLE;
  return new Promise((resolve, reject) => {
    const conn = net.createConnection(sock.socketPath);
    const rpc = rpcPeer(conn, sock.onCall ?? (() => Promise.reject(new Error('No calls back here.'))), unreachable);
    let state: 'challenge' | 'ready' | 'open' = 'challenge';
    const fail = (err: Error) => {
      conn.destroy();
      reject(err);
    };
    conn.on('error', () => fail(new Error(unreachable)));
    conn.on('close', () => state !== 'open' && fail(new Error(unreachable)));
    readLines(conn, (line) => {
      if (state === 'open') return rpc.line(line);
      let frame: { challenge?: string; ready?: boolean; error?: string };
      try {
        frame = JSON.parse(line) as typeof frame;
      } catch {
        return fail(new Error('store.sock sent a malformed line.'));
      }
      if (frame.error) return fail(new Error(frame.error));
      if (state === 'challenge' && frame.challenge) {
        state = 'ready';
        answer(sock.peerDir, frame.challenge)
          .then(() => conn.write(`${JSON.stringify({ token: sock.token, ownerUserId: sock.ownerUserId ?? null, serverUrl: sock.serverUrl })}\n`))
          .catch((err: unknown) => fail(err instanceof Error ? err : new Error(String(err))));
        return;
      }
      if (state === 'ready' && frame.ready) {
        state = 'open';
        resolve(Object.assign(rpc, { conn }));
        return;
      }
      fail(new Error('store.sock did not follow the handshake.'));
    });
  });
}

const sealedBrief = (frame: unknown): string => {
  const f = (frame ?? {}) as { sid?: string; n?: number; box?: string; ticket?: string };
  const box = f.box ?? '';
  return `${f.sid ? `sid=${f.sid.slice(0, 12)}… ` : ''}n=${f.n} ${f.ticket ? 'ticket ' : ''}box ${box.length} chars: ${box.slice(0, 64)}…`;
};

/** What the store service calls back for: the daemon's. */
export type StoreReverse = Pick<DaemonVaultOptions, 'onEngagementPush' | 'startJob' | 'fetchOneDriveToken'> & {
  onMembers: (members: string[]) => void;
  /** The CLI halves of Ask and Categorize, run here, where the sign-ins are. */
  askEngines: AskEngines;
  categorizeEngines: CategorizeEngines;
};

export type RemoteDaemonVault = Omit<DaemonVault, 'keys' | 'runnerStore'> & { agent: AgentStoreCall };

/** The daemon's stores over store.sock. `token` is read at each connect, so
 *  a restarted service's new token is picked up. */
export function remoteDaemonVault(opts: {
  socketPath: string;
  peerDir: string;
  token: () => string;
  ownerUserId: string | null;
  serverUrl: string;
  reverse: StoreReverse;
  log?: (line: string) => void;
}): RemoteDaemonVault {
  const log = opts.log ?? ((line: string) => console.log(`[store] ${line}`));
  let known = new Set<string>();
  let peer: Promise<RpcPeer> | null = null;
  const jobs = new Map<string, JobHandle>();
  const r = opts.reverse;

  const onCall: OnCall = async (method, params, ctx) => {
    const p = (params ?? {}) as Record<string, unknown>;
    switch (method) {
      case 'members-changed':
        known = new Set(Array.isArray(p.members) ? p.members.map(String) : []);
        r.onMembers([...known]);
        return null;
      case 'engagement-push':
        r.onEngagementPush?.();
        return null;
      case 'job': {
        // One Activity row per service job: start, then its updates by id.
        const id = String(p.id);
        if (p.op === 'start') {
          if (r.startJob) jobs.set(id, r.startJob(p.input as Parameters<StartJob>[0]));
          return null;
        }
        const job = jobs.get(id);
        if (!job) return null;
        const args = Array.isArray(p.args) ? p.args : [];
        if (p.op === 'end') jobs.delete(id);
        const fn = job[p.op as 'log' | 'setEngine' | 'setItems' | 'setProgress' | 'end'] as ((...a: unknown[]) => void) | undefined;
        fn?.apply(job, args);
        return null;
      }
      case 'clis':
        return r.askEngines.clis();
      case 'signed-in':
        return r.askEngines.signedIn ? r.askEngines.signedIn(p.cli as never) : true;
      case 'cli-ask':
        return r.askEngines.cli(p.engine as never, String(p.prompt), p.vault as never, ctx.progress, p.settings as never, ctx.signal);
      case 'cli-json':
        return r.categorizeEngines.ask(p.engine as never, (p.model as string | null) ?? null, String(p.system), String(p.prompt), ctx.signal);
      case 'onedrive-token':
        if (!r.fetchOneDriveToken) throw new Error('This runner has no OneDrive token to lend.');
        return r.fetchOneDriveToken();
      default:
        throw new Error(`No call back named ${method}.`);
    }
  };

  const connected = (): Promise<RpcPeer> => {
    peer ??= (async () => {
      const rpc = await connectStore({ socketPath: opts.socketPath, peerDir: opts.peerDir, token: opts.token(), ownerUserId: opts.ownerUserId, serverUrl: opts.serverUrl, onCall });
      rpc.conn.on('close', () => {
        peer = null;
        log('store.sock closed; the next call connects again');
      });
      // Who is let in, as the service reads it now.
      known = new Set(((await rpc.call('members')) as string[]).map(String));
      r.onMembers([...known]);
      return rpc;
    })().catch((err: unknown) => {
      peer = null;
      throw err;
    });
    return peer;
  };
  const call = async (method: string, params?: unknown) => (await connected()).call(method, params);

  return {
    handle: (action: BoardAgentAction, payload: unknown, scope: VouchedScope, transport: ChannelTransport = 'webrtc') => {
      const answer = call('action', { action, payload, scope, transport });
      // What this side sees of a sealed call: ciphertext both ways
      // (.specs/ai-account.md "Store channel"), and which calls still come
      // unsealed (an older app). For checking that, on demand.
      if (process.env.FACTIII_STORE_CHANNEL_DEBUG) {
        if (action !== 'storeSealed') log(`forwarded (not sealed): ${action}`);
        else {
          log(`sealed → ${sealedBrief(payload)}`);
          answer.then((reply) => log(`sealed ← ${sealedBrief(reply)}`), (err: unknown) => log(`sealed ← error: ${String(err)}`));
        }
      }
      return answer;
    },
    isMember: (userId) => known.has(userId),
    members: () => [...known],
    // A store kept in the AI account does not open to board members yet:
    // its service does not report what the owner shares.
    sharesWithBoards: () => false,
    load: async () => {
      await connected();
    },
    ingest: async () => (await call('ingest')) as RunnerVaultIngest | null,
    findings: async () => (await call('findings')) as FindingsJobOutcome,
    close: async () => {
      if (peer) await call('close').catch(() => undefined);
    },
    agent: async (tool, args, ctx) => (await call('agent', { tool, args, ctx })) as { text: string; isError: boolean }
  };
}
