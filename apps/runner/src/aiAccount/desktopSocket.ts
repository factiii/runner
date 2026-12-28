import { spawn } from 'node:child_process';
import { timingSafeEqual } from 'node:crypto';
import fs from 'node:fs/promises';
import net from 'node:net';

import { DESKTOP_SOCKET_COMMANDS } from '@shared/all/helpers/board-agent-core/ai-account';

import { answerChallenge, type PeerCheck } from '../ops/peer';

// `desktop.sock` (.specs/ai-account.md, plan stage 1): how Factiii Desktop,
// in the person's account, drives the runner that lives in the AI account,
// whose folder it can no longer read. The ops socket's wire (ops/server.ts):
// our challenge, the peer's request line, the peer check (the person's uid
// only), the token from the run dir, then one allowlisted runner command,
// run as the AI account, its output streamed back line by line.
//
// The allowlist (DESKTOP_SOCKET_COMMANDS, shared with Desktop) is the whole
// surface: the JSON commands Desktop already reads (status, doctor, pairing,
// nuke) and the service line, never a shell or an arbitrary argv.

export const REFUSED_PEER = 'desktop.sock takes only the person who set up the AI account (peer check failed).';
export const REFUSED_TOKEN = 'desktop.sock takes only the token in its run dir.';
export const REFUSED_COMMAND = 'That runner command is not offered over desktop.sock.';
export const DESKTOP_UNREACHABLE =
  "The runner in the AI account is not answering (desktop.sock). Its LaunchDaemon may be stopped: Factiii Desktop's Repair starts it.";

const REQUEST_TIMEOUT_MS = 10_000;
const MAX_REQUEST_LINE = 64 * 1024;

/** Whether `args` is one of the allowed commands, with only its flags. A
 *  flag value may not itself look like a flag. */
export function allowedCommand(args: unknown): args is string[] {
  if (!Array.isArray(args) || !args.every((a) => typeof a === 'string' && a.length <= 2048)) return false;
  const cmd = DESKTOP_SOCKET_COMMANDS.find((c) => c.words.every((w, i) => args[i] === w));
  if (!cmd) return false;
  for (let i = cmd.words.length; i < args.length; i += 1) {
    const kind = cmd.flags[args[i] as string];
    if (!kind) return false;
    if (kind === 'value') {
      i += 1;
      const value = args[i] as string | undefined;
      if (value === undefined || value.startsWith('-')) return false;
    }
  }
  return true;
}

function sameToken(given: unknown, expected: string): boolean {
  if (typeof given !== 'string') return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export type DesktopFrame =
  | { type: 'challenge'; nonce: string }
  | { type: 'out'; text: string }
  | { type: 'exit'; code: number }
  | { type: 'error'; message: string };

/** Runs one allowed command; `out` gets its output as it prints. `signal`
 *  aborts when the caller hangs up, so nothing it started outlives it. */
export type CommandRunner = (args: string[], out: (text: string) => void, signal: AbortSignal) => Promise<number>;

/** The runner's own CLI as a child, as the AI account. */
export function cliRunner(entry: string[], env: NodeJS.ProcessEnv): CommandRunner {
  return (args, out, signal) =>
    new Promise((resolve) => {
      const child = spawn(entry[0]!, [...entry.slice(1), ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
      signal.addEventListener('abort', () => child.kill());
      const send = (chunk: Buffer) => out(chunk.toString('utf-8'));
      child.stdout.on('data', send);
      child.stderr.on('data', send);
      child.on('error', (err) => {
        out(`${err.message}\n`);
        resolve(127);
      });
      child.on('exit', (code) => resolve(code ?? 1));
    });
}

export async function startDesktopSocket(opts: {
  socketPath: string;
  peer: PeerCheck;
  token: string;
  run: CommandRunner;
  /** After listen: 0660, so the ops group (the person) can connect. */
  mode?: number;
  log?: (line: string) => void;
}): Promise<{ close: () => Promise<void> }> {
  await fs.rm(opts.socketPath, { force: true });
  const log = opts.log ?? (() => undefined);
  const live = new Set<net.Socket>();
  const server = net.createServer((conn) => {
    live.add(conn);
    conn.on('close', () => live.delete(conn));
    conn.on('error', () => undefined);
    const send = (frame: DesktopFrame) => {
      if (!conn.destroyed) conn.write(`${JSON.stringify(frame)}\n`);
    };
    const refuse = (message: string) => {
      send({ type: 'error', message });
      conn.end();
    };
    const hungUp = new AbortController();
    conn.on('close', () => hungUp.abort());
    const nonce = opts.peer.challenge();
    send({ type: 'challenge', nonce });
    const timer = setTimeout(() => conn.destroy(), REQUEST_TIMEOUT_MS);
    let buffer = '';
    let handled = false;
    conn.on('data', (chunk: Buffer) => {
      if (handled) return;
      buffer += chunk.toString('utf-8');
      if (buffer.length > MAX_REQUEST_LINE) {
        handled = true;
        refuse('Request too large.');
        return;
      }
      const newline = buffer.indexOf('\n');
      if (newline === -1) return;
      handled = true;
      clearTimeout(timer);
      let request: { args?: unknown; token?: unknown };
      try {
        request = JSON.parse(buffer.slice(0, newline)) as typeof request;
      } catch {
        refuse('Malformed request.');
        return;
      }
      void (async () => {
        // Who, then the token, then the command: nothing runs for anyone
        // but the person.
        try {
          await opts.peer.verify(nonce);
        } catch (err) {
          log(`peer refused: ${err instanceof Error ? err.message : String(err)}`);
          refuse(REFUSED_PEER);
          return;
        }
        if (!sameToken(request.token, opts.token)) {
          refuse(REFUSED_TOKEN);
          return;
        }
        if (!allowedCommand(request.args)) {
          refuse(REFUSED_COMMAND);
          return;
        }
        log(`run: ${request.args.join(' ')}`);
        const code = await opts.run(request.args, (text) => send({ type: 'out', text }), hungUp.signal);
        send({ type: 'exit', code });
        conn.end();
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
        for (const conn of live) conn.destroy();
        server.close(() => resolve());
      })
  };
}

/** The person's end: run `args` in the AI account, its output to `out`;
 *  resolves its exit code. Rejects with the refusal or DESKTOP_UNREACHABLE. */
export function callDesktopSocket(opts: {
  socketPath: string;
  peerDir: string;
  token: string;
  args: string[];
  out: (text: string) => void;
  timeoutMs?: number;
  answer?: (peerDir: string, nonce: string) => Promise<void>;
}): Promise<number> {
  const answer = opts.answer ?? answerChallenge;
  return new Promise((resolve, reject) => {
    const conn = net.createConnection(opts.socketPath);
    let buffer = '';
    let challenged = false;
    let settled = false;
    const done = (err: Error | null, code = 1) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      conn.destroy();
      if (err) reject(err);
      else resolve(code);
    };
    const timeoutMs = opts.timeoutMs ?? 15 * 60_000;
    const timer = setTimeout(
      () => done(new Error(`desktop.sock: "${opts.args.join(' ')}" got no answer in ${Math.round(timeoutMs / 1000)}s; the AI account's runner may be stuck.`)),
      timeoutMs
    );
    conn.on('error', () => done(new Error(DESKTOP_UNREACHABLE)));
    conn.on('close', () => done(new Error(DESKTOP_UNREACHABLE)));
    conn.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf-8');
      for (let nl = buffer.indexOf('\n'); nl !== -1; nl = buffer.indexOf('\n')) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        let frame: DesktopFrame;
        try {
          frame = JSON.parse(line) as DesktopFrame;
        } catch {
          done(new Error('desktop.sock sent a malformed line.'));
          return;
        }
        if (!challenged) {
          challenged = true;
          if (frame.type !== 'challenge') {
            done(new Error('desktop.sock sent no challenge.'));
            return;
          }
          answer(opts.peerDir, frame.nonce)
            .then(() => conn.write(`${JSON.stringify({ args: opts.args, token: opts.token })}\n`))
            .catch((err: unknown) => done(err instanceof Error ? err : new Error(String(err))));
          continue;
        }
        if (frame.type === 'out') opts.out(frame.text);
        else if (frame.type === 'exit') done(null, frame.code);
        else if (frame.type === 'error') done(new Error(frame.message));
      }
    });
  });
}
