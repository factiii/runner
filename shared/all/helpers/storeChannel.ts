import { chacha20poly1305 } from '@noble/ciphers/chacha.js';
import { bytesToUtf8 } from '@noble/ciphers/utils.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, hexToBytes, utf8ToBytes } from '@noble/hashes/utils.js';

import type { VouchedScope } from './board-agent-core/runner-access';

// The store channel (.specs/ai-account.md "Store channel"): what the device,
// Factiii and the store service agree on: the ticket, the frame layout, the
// session keys and the sealing, once. Each side's session handling is its
// own (shared/utils/helpers/storeChannel.ts on devices,
// apps/runner/src/store/channel.ts in the service).

export const STORE_CHANNEL_INFO = 'factiii-store-channel:v1';
/** How long a ticket may start a session. */
export const STORE_TICKET_TTL_MS = 2 * 60_000;
/** The service no longer has the session (idle, or it restarted): nothing
 *  was opened, so the device gets a new ticket and sends again. */
export const STORE_CHANNEL_GONE = 'The store channel ended. Open a new one.';
/** The service did not take the ticket (expired on the way, another key or
 *  owner): nothing was opened. The device asks Factiii for a new one once;
 *  an app never shows this text. */
export const STORE_TICKET_REFUSED =
  'The store channel ticket is not valid (Factiii issues one per session, for two minutes).';

/** Device → runner → service. `ticket` rides along until the first answer. */
export type StoreSealedFrame = { sid: string; n: number; box: string; ticket?: string };
/** Service → runner → device. */
export type StoreSealedReply = { n: number; box: string };
/** Inside a request's box. */
export type StoreSealedCall = { action: string; payload: unknown };
/** Inside an answer's box: `re` is the request's `n`. */
export type StoreSealedAnswer = { re: number; result?: unknown; error?: string; code?: string };

export type StoreTicket = {
  v: 1;
  runnerId: number;
  /** The device's X25519 public key for this session, base64: the session id. */
  channelKey: string;
  scope: VouchedScope;
  /** ms since the epoch. */
  exp: number;
};

/** `<hex HMAC-SHA256(ticketKey, json)>.<json>` */
export function signStoreTicket(ticketKey: Uint8Array, ticket: StoreTicket): string {
  const json = JSON.stringify(ticket);
  return `${bytesToHex(hmac(sha256, ticketKey, utf8ToBytes(json)))}.${json}`;
}

/** The ticket when its MAC holds, it names `channelKey` and it has not
 *  expired; else null. */
export function readStoreTicket(
  ticketKey: Uint8Array,
  raw: unknown,
  channelKey: string,
  now = Date.now()
): StoreTicket | null {
  if (typeof raw !== 'string') return null;
  const dot = raw.indexOf('.');
  if (dot !== 64) return null;
  const json = raw.slice(dot + 1);
  let mac: Uint8Array;
  try {
    mac = hexToBytes(raw.slice(0, dot));
  } catch {
    return null;
  }
  const want = hmac(sha256, ticketKey, utf8ToBytes(json));
  let diff = 0;
  for (let i = 0; i < want.length; i++) diff |= want[i] ^ mac[i];
  if (diff !== 0) return null;
  let ticket: StoreTicket;
  try {
    ticket = JSON.parse(json) as StoreTicket;
  } catch {
    return null;
  }
  if (ticket.v !== 1 || ticket.channelKey !== channelKey) return null;
  if (typeof ticket.exp !== 'number' || ticket.exp < now) return null;
  return ticket;
}

/** 0: device → service; 1: service → device. */
export type StoreChannelDirection = 0 | 1;

/** Direction byte, 3 zero bytes, `n` as 8 bytes big-endian. */
export function storeFrameNonce(dir: StoreChannelDirection, n: number): Uint8Array {
  const nonce = new Uint8Array(12);
  nonce[0] = dir;
  new DataView(nonce.buffer).setBigUint64(4, BigInt(n));
  return nonce;
}

export const storeFrameAad = (sid: string, dir: StoreChannelDirection): Uint8Array =>
  utf8ToBytes(`${STORE_CHANNEL_INFO}|${sid}|${dir}`);

/** A frame counter both sides take: a whole number, sent once. */
export const isFrameCounter = (n: unknown): n is number =>
  typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;

/** Both directions' keys for a session: HKDF-SHA256 over the X25519 secret,
 *  salted with the device's channel key then the service's public key. */
export function storeSessionKeys(
  shared: Uint8Array,
  channelKey: Uint8Array,
  publicKey: Uint8Array
): { c2s: Uint8Array; s2c: Uint8Array } {
  const salt = new Uint8Array(channelKey.length + publicKey.length);
  salt.set(channelKey);
  salt.set(publicKey, channelKey.length);
  const okm = hkdf(sha256, shared, salt, utf8ToBytes(STORE_CHANNEL_INFO), 64);
  return { c2s: okm.slice(0, 32), s2c: okm.slice(32) };
}

// ChaCha20-Poly1305 from @noble/ciphers on both sides: Factiii Desktop runs
// the store service on its Electron, whose BoringSSL has no
// 'chacha20-poly1305' cipher in node:crypto ("Unknown cipher", seen on
// Factiii Dev), so every frame failed to open there.
const frameBox = (key: Uint8Array, sid: string, dir: StoreChannelDirection, n: number) =>
  chacha20poly1305(key, storeFrameNonce(dir, n), storeFrameAad(sid, dir));

/** `value` as JSON, sealed as frame `n` of `dir`. */
export const sealStoreFrame = (
  key: Uint8Array,
  sid: string,
  dir: StoreChannelDirection,
  n: number,
  value: unknown
): Uint8Array => frameBox(key, sid, dir, n).encrypt(utf8ToBytes(JSON.stringify(value)));

/** The opened JSON; throws when the box was changed or is for another key. */
export const openStoreFrame = (
  key: Uint8Array,
  sid: string,
  dir: StoreChannelDirection,
  n: number,
  sealed: Uint8Array
): unknown => JSON.parse(bytesToUtf8(frameBox(key, sid, dir, n).decrypt(sealed)));
