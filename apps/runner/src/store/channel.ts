import { createPrivateKey, createPublicKey, diffieHellman, generateKeyPairSync, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import type { BoardAgentAction } from '@shared/all/domains/electron';
import { STORE_ACTIONS, type VouchedScope } from '@shared/all/helpers/board-agent-core/runner-access';
import {
  isFrameCounter,
  openStoreFrame,
  readStoreTicket,
  sealStoreFrame,
  STORE_CHANNEL_GONE,
  STORE_TICKET_REFUSED,
  type StoreSealedAnswer,
  type StoreSealedCall,
  type StoreSealedReply,
  storeSessionKeys
} from '@shared/all/helpers/storeChannel';
import { isVaultLocked, VAULT_LOCKED_CODE } from '@shared/all/validators';

// The store service's end of the store channel (.specs/ai-account.md "Store
// channel"): its static X25519 key and ticket key, kept beside the stores,
// and the sessions devices open with a ticket from Factiii. The runner in the
// AI account only carries `storeSealed` frames here and the answers back.

const KEY_FILE = 'store-channel.json';
const IDLE_MS = 30 * 60_000;
/** DER headers that make 32 raw X25519 bytes a Node key object. */
const SPKI = Buffer.from('302a300506032b656e032100', 'hex');
const PKCS8 = Buffer.from('302e020100300506032b656e04220420', 'hex');

export const BAD_TICKET = STORE_TICKET_REFUSED;
export const REPLAYED = 'This store channel frame was already used.';
export const NOT_OPENED =
  'Your store service could not read this request, so nothing was opened (it was changed on the way, or sealed to an old key). Reload to try again; if it keeps failing, open Runners in Factiii Desktop, which publishes the store key again.';

type KeyFile = { secretKey: string; publicKey: string; ticketKey: string };
type Session = { c2s: Uint8Array; s2c: Uint8Array; seen: Set<number>; sent: number; scope: VouchedScope; usedAt: number };

/** The service's keys, made on first use (0600: only the service's account). */
export function storeChannelKeys(configDir: string): KeyFile {
  const file = path.join(configDir, KEY_FILE);
  try {
    return JSON.parse(fs.readFileSync(file, 'utf-8')) as KeyFile;
  } catch {
    // First start.
  }
  const { privateKey, publicKey } = generateKeyPairSync('x25519');
  const keys: KeyFile = {
    secretKey: privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(PKCS8.length).toString('base64'),
    publicKey: publicKey.export({ format: 'der', type: 'spki' }).subarray(SPKI.length).toString('base64'),
    ticketKey: randomBytes(32).toString('base64')
  };
  fs.writeFileSync(file, `${JSON.stringify(keys)}\n`, { mode: 0o600 });
  fs.chmodSync(file, 0o600);
  return keys;
}

export type StoreChannel = {
  /** What Desktop publishes to Factiii under the person's login. */
  published: () => { publicKey: string; ticketKey: string };
  handle: (frame: unknown) => Promise<StoreSealedReply>;
};

export function createStoreChannel(opts: {
  configDir: string;
  /** The pinned Factiii owner: an owner ticket must name them. */
  ownerUserId: () => string;
  run: (action: BoardAgentAction, payload: unknown, scope: VouchedScope) => Promise<unknown>;
  now?: () => number;
}): StoreChannel {
  const now = opts.now ?? Date.now;
  const keys = storeChannelKeys(opts.configDir);
  const secret = createPrivateKey({ key: Buffer.concat([PKCS8, Buffer.from(keys.secretKey, 'base64')]), format: 'der', type: 'pkcs8' });
  const publicKey = Buffer.from(keys.publicKey, 'base64');
  const ticketKey = Buffer.from(keys.ticketKey, 'base64');
  const sessions = new Map<string, Session>();
  /** Channel keys that started a session, until their ticket's exp. */
  const started = new Map<string, number>();

  const start = (sid: string, ticket: unknown): Session => {
    const t = readStoreTicket(ticketKey, ticket, sid, now());
    if (!t) throw new Error(ticket ? BAD_TICKET : STORE_CHANNEL_GONE);
    if (started.has(sid)) throw new Error(REPLAYED);
    if (t.scope.role === 'owner' && t.scope.userId !== opts.ownerUserId()) throw new Error(BAD_TICKET);
    const channelKey = Buffer.from(sid, 'base64');
    if (channelKey.length !== 32) throw new Error(BAD_TICKET);
    const shared = diffieHellman({
      privateKey: secret,
      publicKey: createPublicKey({ key: Buffer.concat([SPKI, channelKey]), format: 'der', type: 'spki' })
    });
    // A low-order key gives all zeros: no secret at all.
    if (shared.every((b) => b === 0)) throw new Error(BAD_TICKET);
    started.set(sid, t.exp);
    // A board member's way in (vault-core/access.ts `board`) needs the
    // runner's own word on which boards it is on, which a ticket does not
    // carry: a store behind this channel does not open to them yet.
    const scope: VouchedScope = t.scope.role === 'member' ? { ...t.scope, boardIds: [] } : t.scope;
    const session = { ...storeSessionKeys(shared, channelKey, publicKey), seen: new Set<number>(), sent: 0, scope, usedAt: now() };
    sessions.set(sid, session);
    return session;
  };

  const prune = () => {
    const at = now();
    for (const [sid, s] of sessions) if (at - s.usedAt > IDLE_MS) sessions.delete(sid);
    for (const [sid, exp] of started) if (exp < at) started.delete(sid);
  };

  return {
    published: () => ({ publicKey: keys.publicKey, ticketKey: keys.ticketKey }),
    handle: async (raw) => {
      prune();
      const frame = (raw ?? {}) as Record<string, unknown>;
      const { sid, n, box } = frame;
      if (typeof sid !== 'string' || !isFrameCounter(n) || typeof box !== 'string') throw new Error(NOT_OPENED);
      const session = sessions.get(sid) ?? start(sid, frame.ticket);
      if (session.seen.has(n)) throw new Error(REPLAYED);
      let call: StoreSealedCall | null;
      try {
        call = openStoreFrame(session.c2s, sid, 0, n, Buffer.from(box, 'base64')) as StoreSealedCall | null;
      } catch {
        call = null;
      }
      if (!call || typeof call.action !== 'string') throw new Error(NOT_OPENED);
      session.seen.add(n);
      session.usedAt = now();
      const action = call.action as BoardAgentAction;
      let answer: StoreSealedAnswer;
      try {
        if (!STORE_ACTIONS.has(action) || action === 'storeSealed') throw new Error(`${call.action} is not a store action.`);
        answer = { re: n, result: await opts.run(action, call.payload, session.scope) };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        answer = { re: n, error: message, ...(isVaultLocked(message) ? { code: VAULT_LOCKED_CODE } : {}) };
      }
      const out = session.sent++;
      return { n: out, box: Buffer.from(sealStoreFrame(session.s2c, sid, 1, out, answer)).toString('base64') };
    }
  };
}
