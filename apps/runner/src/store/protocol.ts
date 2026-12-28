import type net from 'node:net';
import path from 'node:path';

// `store.sock` (.specs/ai-account.md "Store service"): the wire between the
// runner in the AI account and the store service in the protected account
// (ops when on, else the person's). The ops socket's handshake: the server's
// challenge, the client's hello (token, and for the runner the Factiii owner
// it serves), the peer check. Then, unlike ops' one request per connection,
// many NDJSON frames both ways, so a chunked upload pays no challenge per
// chunk, and the service can call back (members changed, an Activity job, a
// CLI Ask run where its sign-in is).

export const STORE_UNREACHABLE =
  "Your stores are kept by the store service in your own account, and it is not answering (store.sock). Factiii Desktop's Repair starts it.";
export const REFUSED_PEER = 'store.sock takes only the AI account and the person who set it up (peer check failed).';
export const REFUSED_TOKEN = 'store.sock takes only the token in its run dir.';
export const REFUSED_METHOD = 'That is not a call store.sock takes.';
export const REFUSED_OWNER =
  'The store service keeps the stores of another Factiii account. A runner paired to someone else cannot open them.';

/** One frame. A large upload chunk is 384 KiB of base64 in JSON. */
export const MAX_FRAME = 16 * 1024 * 1024;

export function storeRunPaths(runDir: string): { socket: string; peerDir: string; token: string } {
  return {
    socket: path.join(runDir, 'store.sock'),
    peerDir: path.join(runDir, 'peer'),
    token: path.join(runDir, 'store.token')
  };
}

/** The runner → service calls, besides the store actions. */
export const RUNNER_METHODS = new Set(['action', 'members', 'ingest', 'findings', 'close', 'agent']);
/** The person's (Factiii Desktop's) calls: the agent grants, and the store
 *  channel's keys that Desktop publishes to Factiii (channel.ts). */
export const PERSON_METHODS = new Set(['grants-get', 'grants-set', 'channel-key']);

/** The runner's hello names the Factiii owner it serves and its server (the
 *  public tag feed the Findings job reads). */
export type Hello = { token: string; ownerUserId?: string | null; serverUrl?: string };

type Frame =
  | { id: number; method: string; params?: unknown }
  | { id: number; result?: unknown; error?: string }
  | { id: number; progress: string }
  | { cancel: number };

export type CallContext = { progress: (text: string) => void; signal: AbortSignal };
export type OnCall = (method: string, params: unknown, ctx: CallContext) => Promise<unknown>;

export type RpcPeer = {
  call(method: string, params?: unknown, opts?: { onProgress?: (text: string) => void; signal?: AbortSignal }): Promise<unknown>;
  /** Notify: no answer awaited, none sent back. */
  notify(method: string, params?: unknown): void;
  readonly closed: boolean;
};

/** Read NDJSON lines off `conn`; a line past MAX_FRAME ends it. */
export function readLines(conn: net.Socket, onLine: (line: string) => void): void {
  let buffer = '';
  conn.on('data', (chunk: Buffer) => {
    buffer += chunk.toString('utf-8');
    for (let nl = buffer.indexOf('\n'); nl !== -1; nl = buffer.indexOf('\n')) {
      const line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      onLine(line);
      if (conn.destroyed) return;
    }
    if (buffer.length > MAX_FRAME) conn.destroy();
  });
}

/** Both ends' calls on one connection, after the handshake: the caller
 *  feeds it each line (`line`). Id 0 is a notification, never answered.
 *  Every open call fails when the connection closes. */
export function rpcPeer(conn: net.Socket, onCall: OnCall, unreachable: string): RpcPeer & { line: (line: string) => void } {
  let next = 1;
  let closed = false;
  const waiting = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; onProgress?: (t: string) => void }>();
  const running = new Map<number, AbortController>();
  const send = (frame: Frame) => {
    if (!conn.destroyed) conn.write(`${JSON.stringify(frame)}\n`);
  };
  conn.on('close', () => {
    closed = true;
    for (const w of waiting.values()) w.reject(new Error(unreachable));
    waiting.clear();
    for (const c of running.values()) c.abort();
    running.clear();
  });

  const line = (raw: string) => {
    let frame: Record<string, unknown>;
    try {
      frame = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      conn.destroy();
      return;
    }
    if (typeof frame.cancel === 'number') {
      running.get(frame.cancel)?.abort();
      return;
    }
    const id = frame.id;
    if (typeof id !== 'number') return;
    if (typeof frame.method === 'string') {
      const controller = new AbortController();
      if (id > 0) running.set(id, controller);
      const ctx: CallContext = { progress: (text) => send({ id, progress: text }), signal: controller.signal };
      void onCall(frame.method, frame.params, ctx).then(
        (result) => id > 0 && send({ id, result }),
        (err: unknown) => id > 0 && send({ id, error: err instanceof Error ? err.message : String(err) })
      ).finally(() => running.delete(id));
      return;
    }
    const w = waiting.get(id);
    if (!w) return;
    if (typeof frame.progress === 'string') {
      w.onProgress?.(frame.progress);
      return;
    }
    waiting.delete(id);
    if (typeof frame.error === 'string') w.reject(new Error(frame.error));
    else w.resolve(frame.result);
  };

  return {
    line,
    get closed() {
      return closed || conn.destroyed;
    },
    notify: (method, params) => send({ id: 0, method, params }),
    call: (method, params, opts = {}) =>
      new Promise((resolve, reject) => {
        if (closed || conn.destroyed) {
          reject(new Error(unreachable));
          return;
        }
        const id = next++;
        waiting.set(id, { resolve, reject, onProgress: opts.onProgress });
        opts.signal?.addEventListener('abort', () => send({ cancel: id }), { once: true });
        send({ id, method, params });
      })
  };
}
