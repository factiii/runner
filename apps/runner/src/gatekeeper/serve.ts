import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { aiIdentity, gateRunDirOf } from '@shared/all/helpers/board-agent-core/ops-identity';
import type { StoreToolContext } from '@shared/all/helpers/board-agent-core/store-tools';

import { readAiAccountSettings } from '../aiAccount/settings';
import { challengePeerCheck, type PeerCheck } from '../ops/peer';
import { CONFIG_DIR } from '../paths';
import { connectStore } from '../store/client';
import { startStoreServer, type Wire } from '../store/server';
import type { Calfree } from './calendar';
import { calendarWindow, freeSlots } from './rules';

// The gatekeeper (.specs/ai-account.md "Gatekeeper"): in the person's
// account (a LaunchAgent, for the Calendar permission), behind
// gatekeeper.sock in its run dir (<you>:<share group> 0750). store.sock's
// wire and peer check; the AI account is its only caller, and `calendar-free`
// its only op: fixed rules in (rules.ts), busy and free blocks out. Every
// crossing, refused ones too, is a line in `<runner dir>/gatekeeper/audit.jsonl`
// (`factiii-runner gatekeeper audit`, Desktop's "Shared with AI").

export const GATEKEEPER_UNREACHABLE =
  "The gatekeeper in your account refused the call or is not answering (gatekeeper.sock). It takes calendar-free only; Factiii Desktop's Repair starts it.";

const GATE_WIRE: Wire = {
  runner: new Set(['calendar-free']),
  person: new Set(),
  refusedPeer: 'gatekeeper.sock takes only the AI account (peer check failed).',
  refusedToken: 'gatekeeper.sock takes only the token in its run dir.',
  refusedMethod: 'That is not a call the gatekeeper takes.',
  unreachable: GATEKEEPER_UNREACHABLE
};

export function gateRunPaths(runDir: string): { socket: string; peerDir: string; token: string } {
  return { socket: path.join(runDir, 'gatekeeper.sock'), peerDir: path.join(runDir, 'peer'), token: path.join(runDir, 'gatekeeper.token') };
}

export type AuditLine = {
  at: string;
  op: string;
  board: string;
  session: string;
  /** What was asked (the window) and what left (counts), or why not. */
  asked?: string;
  result: string;
  refused?: true;
};

export const auditFile = (configDir: string): string => path.join(configDir, 'gatekeeper', 'audit.jsonl');

function writeAudit(configDir: string, line: Omit<AuditLine, 'at'>): void {
  const file = auditFile(configDir);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.appendFileSync(file, `${JSON.stringify({ at: new Date().toISOString(), ...line })}\n`, { mode: 0o600 });
}

/** The newest `limit` crossings, newest last. */
export function readAudit(configDir: string, limit = 200): AuditLine[] {
  let text = '';
  try {
    text = fs.readFileSync(auditFile(configDir), 'utf-8');
  } catch {
    return [];
  }
  return text
    .split('\n')
    .filter(Boolean)
    .slice(-limit)
    .flatMap((l) => {
      try {
        return [JSON.parse(l) as AuditLine];
      } catch {
        return [];
      }
    });
}

const toolContext = (raw: unknown): Pick<StoreToolContext, 'board' | 'session'> => {
  const c = (raw ?? {}) as Record<string, unknown>;
  const text = (v: unknown) => (typeof v === 'string' ? v.slice(0, 100) : '');
  return { board: text(c.board), session: text(c.session) };
};

export async function startGatekeeper(opts: {
  configDir: string;
  socketPath: string;
  token: string;
  peer: PeerCheck;
  aiUid: number;
  calendar: Calfree;
  log?: (line: string) => void;
}): Promise<{ close: () => Promise<void> }> {
  const log = opts.log ?? ((line: string) => console.log(`[gatekeeper] ${line}`));
  const server = await startStoreServer({
    socketPath: opts.socketPath,
    peer: opts.peer,
    token: opts.token,
    runnerUid: opts.aiUid,
    personUid: -1,
    wire: GATE_WIRE,
    log,
    onConnect: () => undefined,
    onRefused: (conn, method) =>
      writeAudit(opts.configDir, { op: method.slice(0, 40), board: '', session: '', result: `refused (uid ${conn.uid})`, refused: true }),
    handle: async (_conn, _method, params) => {
      const p = (params ?? {}) as Record<string, unknown>;
      const { board, session } = toolContext(p.ctx);
      let asked: string | undefined;
      try {
        const w = calendarWindow(p.args);
        asked = `${new Date(w.from).toISOString()} to ${new Date(w.to).toISOString()}, ${w.minMinutes} min`;
        const out = freeSlots(await opts.calendar.busy(w.from, w.to), w);
        writeAudit(opts.configDir, { op: 'calendar-free', board, session, asked, result: `${out.busy.length} busy, ${out.free.length} free` });
        return out;
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        writeAudit(opts.configDir, { op: 'calendar-free', board, session, asked, result: reason.slice(0, 300), refused: true });
        throw new Error(reason);
      }
    }
  });
  log(`gatekeeper.sock up at ${opts.socketPath} for uid ${opts.aiUid}`);
  return server;
}

/** `gatekeeper serve` as its LaunchAgent runs it: the run dir the setup
 *  script made, a fresh token, the AI account's uid. */
export async function runGatekeeperServe(calendar: Calfree): Promise<{ close: () => Promise<void> }> {
  const id = aiIdentity();
  if (!id) throw new Error('gatekeeper serve belongs to a runner with an AI account (Factiii or Factiii Dev).');
  const runDir = gateRunDirOf(id);
  const st = fs.lstatSync(runDir);
  if (!st.isDirectory() || st.uid !== process.getuid!()) throw new Error(`${runDir} is not this account's directory: run the AI account setup again.`);
  const paths = gateRunPaths(runDir);
  const aiUid = Number(execFileSync('id', ['-u', id.user], { encoding: 'utf-8' }).trim());
  const token = randomBytes(32).toString('hex');
  fs.writeFileSync(`${paths.token}.tmp`, `${token}\n`, { mode: 0o640 });
  fs.renameSync(`${paths.token}.tmp`, paths.token);
  fs.chmodSync(paths.token, 0o640);
  return startGatekeeper({
    configDir: CONFIG_DIR,
    socketPath: paths.socket,
    token,
    peer: challengePeerCheck({ peerDir: paths.peerDir, allowedUids: new Set([aiUid]) }),
    aiUid,
    calendar
  });
}

/** The AI side: gatekeeper.sock, when this runner runs as the AI account
 *  with it on; else null. */
export function aiAccountGatekeeper(): { socketPath: string; peerDir: string; tokenFile: string } | null {
  const id = aiIdentity();
  if (!id || os.userInfo().username !== id.user || !readAiAccountSettings(CONFIG_DIR, process.platform, id).enabled) return null;
  const paths = gateRunPaths(gateRunDirOf(id));
  return { socketPath: paths.socket, peerDir: paths.peerDir, tokenFile: paths.token };
}

/** One call over gatekeeper.sock, one connection. */
export async function callGatekeeper(
  sock: { socketPath: string; peerDir: string; tokenFile: string },
  method: string,
  params: unknown
): Promise<unknown> {
  let token = '';
  try {
    token = fs.readFileSync(sock.tokenFile, 'utf-8').trim();
  } catch {
    throw new Error(GATEKEEPER_UNREACHABLE);
  }
  const rpc = await connectStore({ socketPath: sock.socketPath, peerDir: sock.peerDir, token, unreachable: GATEKEEPER_UNREACHABLE });
  try {
    return await rpc.call(method, params);
  } finally {
    rpc.conn.destroy();
  }
}
