import { timingSafeEqual } from 'node:crypto';
import fs from 'node:fs/promises';
import net from 'node:net';

import type { PeerCheck } from '../ops/peer';
import {
  type CallContext,
  type Hello,
  PERSON_METHODS,
  readLines,
  REFUSED_METHOD,
  REFUSED_PEER,
  REFUSED_TOKEN,
  rpcPeer,
  type RpcPeer,
  RUNNER_METHODS,
  STORE_UNREACHABLE
} from './protocol';

// The service's end of store.sock (protocol.ts), and with `wire` of
// gatekeeper.sock (gatekeeper/serve.ts). Two kinds of peer: the AI
// account's runner (the store calls, and it answers the reverse ones) and
// the person (Factiii Desktop: the agent grants). Each kind has its own
// methods; any other closes the connection.

const HELLO_TIMEOUT_MS = 10_000;

export type StorePeerKind = 'runner' | 'person';
export type StoreConnection = { kind: StorePeerKind; uid: number; hello: Hello; rpc: RpcPeer };

export type Wire = {
  runner: ReadonlySet<string>;
  person: ReadonlySet<string>;
  refusedPeer: string;
  refusedToken: string;
  refusedMethod: string;
  unreachable: string;
};

const STORE_WIRE: Wire = {
  runner: RUNNER_METHODS,
  person: PERSON_METHODS,
  refusedPeer: REFUSED_PEER,
  refusedToken: REFUSED_TOKEN,
  refusedMethod: REFUSED_METHOD,
  unreachable: STORE_UNREACHABLE
};

function sameToken(given: unknown, expected: string): boolean {
  if (typeof given !== 'string') return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export async function startStoreServer(opts: {
  socketPath: string;
  peer: PeerCheck;
  token: string;
  /** Who is which: the AI account's uid and the person's. */
  runnerUid: number;
  personUid: number;
  /** A peer passed the handshake; throw to refuse it (the reason is sent). */
  onConnect: (conn: StoreConnection) => void;
  handle: (conn: StoreConnection, method: string, params: unknown, ctx: CallContext) => Promise<unknown>;
  mode?: number;
  log?: (line: string) => void;
  /** Another socket on this wire (the gatekeeper's): its methods per peer
   *  kind and its refusals. Default: store.sock's. */
  wire?: Wire;
  /** A method outside the peer's set, before the connection closes. */
  onRefused?: (conn: StoreConnection, method: string) => void;
}): Promise<{ close: () => Promise<void> }> {
  const wire = opts.wire ?? STORE_WIRE;
  await fs.rm(opts.socketPath, { force: true });
  const log = opts.log ?? (() => undefined);
  const live = new Set<net.Socket>();
  const server = net.createServer((sock) => {
    live.add(sock);
    sock.on('close', () => live.delete(sock));
    sock.on('error', () => undefined);
    const refuse = (error: string) => {
      if (!sock.destroyed) sock.end(`${JSON.stringify({ error })}\n`);
    };
    const nonce = opts.peer.challenge();
    sock.write(`${JSON.stringify({ challenge: nonce })}\n`);
    const timer = setTimeout(() => sock.destroy(), HELLO_TIMEOUT_MS);
    let state: 'hello' | 'checking' | 'open' = 'hello';
    let conn: StoreConnection | null = null;
    const pending: string[] = [];
    const rpc = rpcPeer(
      sock,
      (method, params, ctx) => {
        const allowed = conn!.kind === 'runner' ? wire.runner : wire.person;
        if (!allowed.has(method)) {
          log(`${conn!.kind} uid ${conn!.uid} sent ${method.slice(0, 40)}: closed`);
          opts.onRefused?.(conn!, method);
          sock.destroy();
          return Promise.reject(new Error(wire.refusedMethod));
        }
        return opts.handle(conn!, method, params, ctx);
      },
      wire.unreachable
    );
    readLines(sock, (line) => {
      if (state === 'open') return rpc.line(line);
      if (state === 'checking') return void pending.push(line);
      state = 'checking';
      clearTimeout(timer);
      let hello: Hello;
      try {
        hello = JSON.parse(line) as Hello;
      } catch {
        return refuse('Malformed hello.');
      }
      void (async () => {
        let uid: number;
        try {
          uid = (await opts.peer.verify(nonce)).uid;
        } catch (err) {
          log(`peer refused: ${err instanceof Error ? err.message : String(err)}`);
          return refuse(wire.refusedPeer);
        }
        if (!sameToken(hello.token, opts.token)) return refuse(wire.refusedToken);
        const kind: StorePeerKind | null = uid === opts.runnerUid ? 'runner' : uid === opts.personUid ? 'person' : null;
        if (!kind) return refuse(wire.refusedPeer);
        conn = { kind, uid, hello, rpc };
        try {
          opts.onConnect(conn);
        } catch (err) {
          return refuse(err instanceof Error ? err.message : String(err));
        }
        state = 'open';
        sock.write(`${JSON.stringify({ ready: true })}\n`);
        for (const l of pending.splice(0)) rpc.line(l);
      })();
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.socketPath, () => resolve());
  });
  await fs.chmod(opts.socketPath, opts.mode ?? 0o660);
  return {
    close: () =>
      new Promise<void>((resolve) => {
        for (const sock of live) sock.destroy();
        server.close(() => resolve());
      })
  };
}
