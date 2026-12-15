// Secure chat (.specs/secure-chat.md): the Signal-model encrypted chat. The
// wire formats the server, the engine and both clients agree on. Nothing here
// encrypts: Olm (vodozemac, packages/e2ee-core) does, one ciphertext per
// recipient device. The server relays each one and deletes it on ack.

import type { SecureAttachment } from './secureAttachments';

/** What this app supports, told to the server per device (secure.reportLevel).
 *  1: imported regular chats and resend. */
export const SECURE_CLIENT_LEVEL = 1;
/** The level every member's live device needs before a regular chat converts
 *  (.specs/secure-chat.md → Conversion). */
export const SECURE_CONVERSION_LEVEL = 1;

/** A message that did not decrypt on this device, by where it stands. */
export const undecryptableText = (
  state: 'waiting' | 'asked' | 'gone' | undefined,
  sender: string
): string =>
  state === 'gone'
    ? `Couldn't decrypt this message from ${sender}. Ask them to resend it.`
    : `A message from ${sender} didn't decrypt on this device. Asking their device to send it again.`;

export const SECURE_LIMITS = {
  /** Members in one secure chat (pairwise encryption, no Sender Keys yet). */
  maxMembers: 50,
  /** A row this device cannot decrypt waits this long for its sender to send
   *  the message again, then shows as "Couldn't decrypt". */
  undecryptableHoldMs: 3 * 24 * 60 * 60 * 1000,
  /** Rows held per sending device: past this, one more is not kept. */
  maxUndecryptablePerSender: 50,
  /** A sender re-sends only a message this young, to a member who was in the
   *  chat when it was sent. */
  resendWindowMs: 30 * 24 * 60 * 60 * 1000,
  /** Re-send requests one device answers from one asking device, per hour. */
  maxResendsPerHour: 60,
  /** Linked devices (web, desktop) per user, besides the primary phone. */
  maxLinkedDevices: 5,
  /** As Signal: a linked device that has not read its mailbox for this long
   *  is unlinked (45 days), */
  linkedIdleMs: 45 * 24 * 60 * 60 * 1000,
  /** and when the main device has not for this long (30 days), every linked
   *  device of the person is. The sweep does both (secureMailboxSweep.ts). */
  primaryIdleMs: 30 * 24 * 60 * 60 * 1000,
  /** Envelopes in one `secure.send`: members x their devices, plus mine. */
  maxEnvelopesPerSend: 400,
  /** One Olm ciphertext, base64. A chat message, not a file. */
  maxEnvelopeBytes: 65_536,
  /** One sealed envelope, base64: an Olm ciphertext and its sender, sealed.
   *  Room for v2's X-Wing ciphertext (1,120 bytes) on top of v1. */
  maxSealedBytes: 92_000,
  /** A mailbox row never collected is deleted after this: a year, so a
   *  device offline for months still gets everything. What does expire
   *  leaves a marker row, and the device says so (SECURE_EXPIRED_ROW_TYPE). */
  mailboxTtlMs: 365 * 24 * 60 * 60 * 1000,
  /** A link QR's token lives this long. */
  linkTokenTtlMs: 10 * 60 * 1000,
  /** History the phone sends a newly linked device, per chat. */
  linkHistoryMs: 30 * 24 * 60 * 60 * 1000,
  /** Messages in one link-history event. */
  linkHistoryChunk: 100,
  /** Messages the main device hands over at a time (one window: one send,
   *  or one frame on the direct link), and the keys of named chats beside
   *  them, which are a send each: few, under the API's per-second limit. */
  linkWindowMessages: 1_000,
  linkWindowKeys: 10,
  /** Between two windows through the mailbox: with the new device's
   *  answers, half of what `secure.send` allows one person (600 in 10
   *  minutes), so their own messages still go. */
  linkWindowMs: 4_000,
  /** After a window that did not go (offline, a limit): the next try. */
  linkRetryMs: 60_000,
  /** How long the direct link between the two devices may take to open
   *  before the history goes through the mailbox, and how long one window
   *  on it may wait for the other device's answer. */
  linkDirectWaitMs: 10_000,
  linkDirectAckMs: 30_000,
  /** No progress for this long reads as paused. */
  linkPausedMs: 20_000,
  /** A body in one event, in characters. A longer one (regular chat has no
   *  maximum) goes as a head and `body-part` events. */
  maxBodyChars: 10_000,
  /** Characters in a head or a part: at JSON's worst (6 bytes a character)
   *  its ciphertext stays under maxEnvelopeBytes. */
  bodyPartChars: 6_000,
  /** Parts of one body: what the server's 100 MB request limit could hold. */
  maxBodyParts: Math.ceil((100 * 1024 * 1024) / 6_000),
  /** How long the author can take back a delete, as regular chat. */
  restoreWindowMs: 30 * 24 * 60 * 60 * 1000,
  /** Messages one report may name. */
  maxReportMessages: 20,
  /** One-time keys a device may hold on the server. */
  maxOneTimeKeys: 100,
  /** Keep this many uploaded; top up below half of it. */
  targetOneTimeKeys: 50
} as const;

export type SecureChatKind = 'DM' | 'GROUP';
export type SecureMemberRole = 'ADMIN' | 'MEMBER';
export type SecureDeviceKind = 'PRIMARY' | 'LINKED';

/** The QR a browser shows to be linked: `factiii-link:v1:<linkToken>`. */
export const SECURE_LINK_QR_PREFIX = 'factiii-link:v1:';
export const encodeLinkQr = (linkToken: string): string =>
  SECURE_LINK_QR_PREFIX + linkToken;
export function parseLinkQr(text: string): string | null {
  if (!text.startsWith(SECURE_LINK_QR_PREFIX)) return null;
  const token = text.slice(SECURE_LINK_QR_PREFIX.length);
  return /^[A-Za-z0-9_-]{32,128}$/.test(token) ? token : null;
}

/**
 * The exact text a device signs over its own keys, and the server and the
 * peers verify. Versioned and labelled so a signature cannot be replayed as
 * a signature of anything else.
 */
export const e2eeDeviceSigningText = (
  userId: number,
  curve25519: string,
  ed25519: string
): string => `factiii-e2ee-device:v1|${userId}|${curve25519}|${ed25519}`;

/** The text a device signs over each one-time or fallback key it uploads. */
export const e2eeKeySigningText = (
  userId: number,
  curve25519: string,
  keyId: string,
  publicKey: string,
  fallback: boolean
): string =>
  `factiii-e2ee-${fallback ? 'fallback' : 'otk'}:v1|${userId}|${curve25519}|${keyId}|${publicKey}`;

/**
 * The text a user's primary device signs over a linked device's id and
 * keys. A client trusts a linked device only with this signature by the
 * user's current primary (the trust rule in .specs/secure-chat-devices.md →
 * Devices). The id is in it (v2) so a linked device cannot name another
 * device's id, to a peer or to a Vault mailbox.
 */
export const e2eeLinkSigningText = (
  userId: number,
  deviceId: number,
  curve25519: string,
  ed25519: string
): string =>
  `factiii-e2ee-link:v2|${userId}|${deviceId}|${curve25519}|${ed25519}`;

/** The text a device signs over its seal key (.specs/secure-chat.md → Sealed
 *  sender): the X25519 key senders seal to. A sender seals only to a key
 *  carrying the device's own signature, so the server cannot swap it. */
export const e2eeSealKeySigningText = (
  userId: number,
  curve25519: string,
  sealKey: string
): string => `factiii-e2ee-seal:v1|${userId}|${curve25519}|${sealKey}`;

/** The same over the device's post-quantum seal key: an X-Wing (X25519 +
 *  ML-KEM-768) public key that senders seal to instead, when it is signed. */
export const e2eePqSealKeySigningText = (
  userId: number,
  curve25519: string,
  pqSealKey: string
): string => `factiii-e2ee-seal:v2|${userId}|${curve25519}|${pqSealKey}`;

/** The sender certificate inside a sealed envelope: the sending device's
 *  signature that it is this user's device with this identity key. */
export const e2eeSenderCertSigningText = (
  userId: number,
  deviceId: number,
  curve25519: string
): string => `factiii-e2ee-sender:v1|${userId}|${deviceId}|${curve25519}`;

// ── Events: the plaintext inside one Olm ciphertext ─────────────────────────

interface SecureEventBase {
  v: 1;
  /** Client-made uuid. A message's id is its id everywhere, on every device. */
  id: string;
  chatId: string;
  /** ISO time on the sender's device. */
  sentAt: string;
  /** The sender. The receiver checks both against the Olm session it came
   *  on and the server's senderUserId/senderDeviceId. */
  userId: number;
  deviceId: number;
  /** The sender's delivery key (.specs/secure-chat.md → Sealed sender), so
   *  the receiver can send to them sealed. Never to someone a block stands
   *  with. Older clients ignore it. */
  deliveryKey?: string;
}

export interface SecureMessageEvent extends SecureEventBase {
  t: 'message';
  body: string;
  /** The id of the message this replies to. A thread reply names its root
   *  here too, so a client older than threads shows it as a quoted reply. */
  replyTo?: string;
  /** A reply in the thread of this root message, as regular chat's. */
  threadRoot?: string;
  /** Sealed files (domains/secureAttachments.ts). `body` then ends in a line
   *  a client older than attachments shows instead. */
  attachments?: SecureAttachment[];
  /** Who this message @mentions, chosen on the sender's device. Inside the
   *  ciphertext: the server never learns who was mentioned. */
  mentions?: number[];
  /** `body` is only the start: this many `body-part` events complete it. */
  more?: number;
  /** Disappearing messages: the chat's timer when it was sent, in seconds.
   *  Each device deletes it this long after it was read there (mine: after
   *  it was sent). Older clients keep it. */
  expiresIn?: number;
}

export interface SecureEditEvent extends SecureEventBase {
  t: 'edit';
  messageId: string;
  body: string;
  /** As on a message. */
  more?: number;
}

export interface SecureDeleteEvent extends SecureEventBase {
  t: 'delete';
  messageId: string;
}

/** The author takes back a delete inside `restoreWindowMs`. Other devices
 *  wiped the text when it was deleted, so this carries it again; only the
 *  author's own devices kept it. A client that does not know this type drops
 *  it and the message stays deleted there. */
export interface SecureRestoreEvent extends SecureEventBase {
  t: 'restore';
  messageId: string;
  body: string;
  attachments?: SecureAttachment[];
  /** As on a message. */
  more?: number;
}

export interface SecureReactionEvent extends SecureEventBase {
  t: 'reaction';
  messageId: string;
  emoji: string;
  /** false = remove this reaction of mine. */
  add: boolean;
  /** Set by clients that keep several reactions per person: `add` adds this
   *  emoji to mine. Without it (an older client) `add` replaces mine. */
  multi?: true;
}

export interface SecureReadEvent extends SecureEventBase {
  t: 'read';
  /** Everything up to and including this message is read. */
  messageId: string;
}

/** Members or name changed: re-read `secure.chat` (the server is the source
 *  of truth for membership). */
export interface SecureChatChangedEvent extends SecureEventBase {
  t: 'chat';
  /** The chat's key (base64, 32 bytes), which seals its name on the server
   *  (.specs/secure-chat.md → Chat names). Only members' devices get it. */
  nameKey?: string;
}

/** The chat's disappearing-messages timer changed (seconds; 0 = off). A
 *  client that does not know this type drops it. */
export interface SecureTimerEvent extends SecureEventBase {
  t: 'timer';
  expiresIn: number;
}

/** A message as the phone sends it to a newly linked device. */
export interface SecureHistoryMessage {
  id: string;
  userId: number;
  deviceId: number;
  sentAt: string;
  body: string;
  replyTo?: string;
  threadRoot?: string;
  attachments?: SecureAttachment[];
  mentions?: number[];
  editedAt?: string;
  deletedAt?: string;
  reactions?: { userId: number; emoji: string }[];
}

/** Phone → a newly linked device of the same user. `chatId` is the chat the
 *  chunk belongs to. */
export interface SecureLinkHistoryEvent extends SecureEventBase {
  t: 'link-history';
  messages: SecureHistoryMessage[];
  /** With one message in `messages`: `body-part` events complete its body. */
  more?: number;
  /** Messages of this copy handed over so far, this chunk included, and how
   *  many there are in all. Absent from a main device older than them. */
  done?: number;
  total?: number;
  /** The copy of everything older than the first 30 days (`link-more`). */
  older?: true;
  /** The last chunk of a window: answer with `link-ack`, and the next
   *  window comes. Only in the older copy, which only a device that knows
   *  `link-ack` asks for. */
  ack?: true;
}

/** The rest of a long body. The receiver holds the event named `of` and its
 *  parts until all are in, then files them as one event. A client that does
 *  not know this type drops it and keeps the head. */
export interface SecureBodyPartEvent extends SecureEventBase {
  t: 'body-part';
  /** The id of the event this continues. */
  of: string;
  /** 0-based, of `total`. */
  index: number;
  total: number;
  body: string;
}

/** Phone → a newly linked device: history is complete. `chatId` is ''. */
export interface SecureLinkDoneEvent extends SecureEventBase {
  t: 'link-done';
  /** After the first 30 days: how many older messages the main device
   *  holds, and the sort key they are older than. The new device may ask
   *  for them (`link-more`). Absent: none, or an older main device. */
  older?: number;
  before?: string;
  /** The older copy is complete too. */
  all?: true;
  /** Linked with "transfer nothing": `older` is everything, kept as an offer
   *  the person already said not now to, so it can be taken later. */
  later?: true;
}

/** A linked device → my main device: send everything older than `before`
 *  (as `link-done` named it). `chatId` is ''. */
export interface SecureLinkMoreEvent extends SecureEventBase {
  t: 'link-more';
  before: string;
}

/** A linked device → my main device: the window whose last chunk asked
 *  (`ack`) is filed. `chatId` is ''. */
export interface SecureLinkAckEvent extends SecureEventBase {
  t: 'link-ack';
}

/** Between my main device and a linked one: the WebRTC description (with
 *  its ICE candidates and the DTLS fingerprint) of the direct link history
 *  goes over (.specs/secure-chat-devices.md → Device linking). The main device
 *  offers; `answer` is the linked device's. `dial` names the try. Inside
 *  Olm, so only my own devices can be at either end. `chatId` is ''. */
export interface SecureLinkRtcEvent extends SecureEventBase {
  t: 'link-rtc';
  dial: string;
  sdp: string;
  answer?: true;
}

/** To the one device that sent `messageId`, which this device could not
 *  decrypt: send it to me again. Carries the id only. */
export interface SecureResendEvent extends SecureEventBase {
  t: 'resend';
  messageId: string;
}

/** The answer when the sender's device no longer has that message. */
export interface SecureResendMissingEvent extends SecureEventBase {
  t: 'resend-missing';
  messageId: string;
}

/** Phone → my linked devices: my mail left this Vault (delivery was turned
 *  off, or moved to another runner). A linked device that was offline for
 *  the whole time delivery was on never saw that address, and rows may wait
 *  for it there: it reads that Vault until `until` (ms). `chatId` is ''. */
export interface SecureVaultMovedEvent extends SecureEventBase {
  t: 'vault-moved';
  runnerId: number;
  mailKey: string;
  until: number;
}

export type SecureEvent =
  | SecureMessageEvent
  | SecureEditEvent
  | SecureDeleteEvent
  | SecureRestoreEvent
  | SecureReactionEvent
  | SecureReadEvent
  | SecureChatChangedEvent
  | SecureTimerEvent
  | SecureLinkHistoryEvent
  | SecureBodyPartEvent
  | SecureLinkDoneEvent
  | SecureLinkMoreEvent
  | SecureLinkAckEvent
  | SecureLinkRtcEvent
  | SecureVaultMovedEvent
  | SecureResendEvent
  | SecureResendMissingEvent;

export type SecureEventType = SecureEvent['t'];

/** Members named `@username` in a body, outside code, as regular chat tags
 *  them. Everyone's name is matched whole and regardless of case. */
export function secureMentionIds(
  body: string,
  members: readonly { id: number; username: string }[]
): number[] {
  const text = body.replace(/```[\s\S]*?```|`[^`\n]*`/g, ' ');
  const named = new Set(
    [...text.matchAll(/(?:^|[^\w@])@([\w.-]+)/g)].map((m) =>
      (m[1] ?? '').replace(/[.-]+$/, '').toLowerCase()
    )
  );
  return members
    .filter((m) => named.has(m.username.toLowerCase()))
    .map((m) => m.id);
}

// ── Router inputs (shared/all/validators/secureChat.ts validates them) ──────

/** One Olm ciphertext for one device. `type` is Olm's message type (0 =
 *  pre-key, 1 = normal). */
export interface SecureEnvelopeInput {
  deviceId: number;
  type: 0 | 1;
  body: string;
  /** The message's id, outside the ciphertext: what a device that cannot
   *  decrypt it asks its sender to send again. Only on a message. */
  ref?: string;
}

/** `secure.send`. `chatId` is omitted only for link-history/link-done, which
 *  may go only to the sender's own devices. */
export interface SecureSendInput {
  senderDeviceId: number;
  chatId?: string;
  envelopes: SecureEnvelopeInput[];
  /** Push the recipients ("New message"). False for edits,
   *  reactions, reads and link events. */
  notify: boolean;
  /** With `notify`, push only these people: a thread reply reaches the people
   *  in that thread, as regular chat's. Absent = every recipient. */
  notifyUserIds?: number[];
  /** A delete or a taken-back reaction: the one thing that still goes to the
   *  other person across a block, as in regular chat. The server cannot read
   *  it, so it never pushes one, and the receiver's device files nothing else
   *  from a blocked person. */
  retract?: true;
  /** The person sending saw that a recipient's runner is unreachable and
   *  chose "Send through server" for this message. The only way a row for a
   *  Vault user is accepted (SECURE_VAULT_ONLY). The ciphertexts are the ones
   *  already sealed for that Vault. Never set by the app on its own. */
  vaultChoice?: typeof SECURE_SENDER_CHOSE_SERVER;
}

export const SECURE_SENDER_CHOSE_SERVER = 'sender-chose-server';

/** One sealed envelope: SecureSealedContent sealed to the device's seal key. */
export interface SecureSealedEnvelopeInput {
  deviceId: number;
  body: string;
  /** As on SecureEnvelopeInput. */
  ref?: string;
}

/**
 * `secure.sendSealed` (.specs/secure-chat.md → Sealed sender): no session,
 * so the server does not learn who sent it. Every envelope is for a device
 * of one person, whose delivery key the sender shows (its SHA-256 is that
 * person's verifier on the server). One call per person, so the set of
 * devices in one call does not name the sender either.
 */
export interface SecureSendSealedInput {
  chatId: string;
  deliveryKey: string;
  envelopes: SecureSealedEnvelopeInput[];
  /** The row counts as unread (a browser's badge), as `notify` without
   *  `notifyUserIds` on `secure.send`. Never on my own devices' copies. */
  notify: boolean;
  /** Push that person. False on my own devices' copies, for a retraction and
   *  for someone a thread reply does not notify. The server cannot check it. */
  push: boolean;
  vaultChoice?: typeof SECURE_SENDER_CHOSE_SERVER;
}

/** What a sealed envelope holds, once its device opens it. */
export interface SecureSealedContent {
  userId: number;
  deviceId: number;
  curve25519: string;
  /** The sending device's signature over e2eeSenderCertSigningText. */
  cert: string;
  type: 0 | 1;
  body: string;
}

/** A block in a two-person chat, in either direction. It does not say who
 *  blocked whom. The same words as regular chat. */
/** Disappearing messages (.specs/secure-chat.md): the timers a chat can
 *  have, in seconds, 0 = off. */
export const SECURE_DISAPPEAR_OPTIONS: { seconds: number; label: string }[] = [
  { seconds: 0, label: 'Off' },
  { seconds: 5 * 60, label: '5 minutes' },
  { seconds: 60 * 60, label: '1 hour' },
  { seconds: 24 * 60 * 60, label: '1 day' },
  { seconds: 7 * 24 * 60 * 60, label: '1 week' },
  { seconds: 28 * 24 * 60 * 60, label: '4 weeks' }
];

export const disappearLabel = (seconds: number): string =>
  SECURE_DISAPPEAR_OPTIONS.find((o) => o.seconds === seconds)?.label ??
  `${Math.round(seconds / 60)} minutes`;

/** The transcript's note for a timer change. */
export const disappearNote = (who: string, seconds: number): string =>
  seconds > 0
    ? `${who} set disappearing messages to ${disappearLabel(seconds)}`
    : `${who} turned off disappearing messages`;

export const SECURE_BLOCKED = "You can't message this person.";

/** What a device says it is when it registers (`E2eeDevice.platform`): the
 *  phone app, the Factiii desktop app, or a plain web browser. */
export const SECURE_DEVICE_PLATFORMS = ['PHONE', 'DESKTOP', 'BROWSER'] as const;
export type SecureDevicePlatform = (typeof SECURE_DEVICE_PLATFORMS)[number];

/** A call for a device the server no longer has live: unlinked from the main
 *  device, or replaced. The engine then asks where the device stands and the
 *  screens say so (the link screen), so no client shows it as an error. */
export const SECURE_DEVICE_GONE = 'This device is not registered.';

/** `secure.registerPrimary` with `ifNoPrimary` (the desktop app), for someone
 *  whose chats already live on a main device: it never replaces a phone, and
 *  another computer only when the person starts over (`startOver`). */
export const SECURE_PRIMARY_EXISTS =
  'Your chats are already set up on another device. Link this one to it.';

/** `secure.registerPrimary` from a plain browser: as Signal, a browser is
 *  only ever a linked device (Jon, 2026-11-27). */
export const SECURE_BROWSER_NOT_MAIN =
  'A web browser cannot be your main device. Link it from your phone, or set up chat in the Factiii desktop app.';

/** A mailbox row as `secure.fetch` returns it. */
export interface SecureMailboxRow {
  id: number;
  senderUserId: number;
  senderDeviceId: number;
  senderCurve25519: string;
  chatId: string | null;
  type: 0 | 1;
  body: string;
  createdAt: string;
  /** The message id its sender put beside the ciphertext (SecureEnvelopeInput). */
  ref?: string;
  /** A marker, not a message: this many rows for this device in `chatId`
   *  expired uncollected. Nothing to decrypt. An older client finds it does
   *  not open and drops it. */
  expired?: number;
}

/** A sealed row as `secure.fetch` returns it: no sender. `sealed` opens to
 *  SecureSealedContent under this device's seal key. */
export interface SecureSealedMailboxRow {
  id: number;
  chatId: string | null;
  sealed: string;
  createdAt: string;
  ref?: string;
}

export type SecureFetchedRow = SecureMailboxRow | SecureSealedMailboxRow;

/** The stored `messageType` of an expiry marker, on the server and a Vault.
 *  Olm's own types are 0 and 1. Its count is in the row's ciphertext column. */
export const SECURE_EXPIRED_ROW_TYPE = 2;
/** The stored `messageType` of a sealed row (no sender columns). */
export const SECURE_SEALED_ROW_TYPE = 3;

/** `secure.sendSealed`'s refusal of a delivery key that is not the
 *  person's current one (rotated by a block, a new phone): the sender
 *  forgets it and sends that person's copies identified. */
export const SECURE_SEALED_REFUSED =
  'This delivery key is not current. Send identified.';

/** What the push and any server-made preview says. */
export const SECURE_PREVIEW = 'New message';

// ── Report (.specs/secure-chat.md → Report) ─────────────────────────────────

// The Signal way (Jon, 2026-11-24): a report names who sent it, the chat, and
// one random id per reported message. Never text, files or keys. Reporting
// also blocks the sender.

/** What the person reporting is told before they confirm. */
export const SECURE_REPORT_NOTICE =
  'Factiii will see who sent it, not what it says. They will also be blocked. Nobody in the chat is told.';

/** What an admin reads where a regular report shows the text. */
export const SECURE_REPORT_NO_CONTENT =
  'Reported from an end-to-end encrypted chat. The reporter’s device sent no content, so Factiii cannot view what was said. The report names the sender and the chat only.';

/** An older app tried to send message text with a report. */
export const SECURE_REPORT_NO_TEXT =
  'Update Factiii to report from an encrypted chat. Message text is never sent.';

/** Someone several people reported, in chats they started, may not start new
 *  ones for a while (as Signal challenges a reported sender). */
export const SECURE_SENDING_LIMIT = {
  /** Different people who reported them. */
  reporters: 3,
  /** Reports older than this stop counting, which lifts the limit. */
  windowMs: 3 * 24 * 60 * 60 * 1000
} as const;

export const SECURE_SENDING_LIMITED =
  'You can’t start new chats for a while: people you started chats with reported you. Your existing chats still work.';

/** `secure.report`. `reportIds`: one random id per reported message, made
 *  for this report only, so nothing ties it to the message. */
export interface SecureReportInput {
  chatId: string;
  senderId: number;
  reportIds: string[];
  /** A reason from the rules list. Absent: the first sitewide rule. */
  ruleId?: number;
  childSafety?: boolean;
}

// ── Vault mailbox (.specs/secure-chat.md → Vault mailbox) ───────────────────
// A person who turns on Vault delivery gets every secure chat message through
// their own runner. The sender's device hands the ciphertexts to the runner
// over WebRTC; our server holds none of them, not even in passing. It keeps
// only the signed address below, the WebRTC handshake and contentless wakes.

export const SECURE_VAULT_LIMITS = {
  /** Envelopes in one delivery: one Vault user's devices (their primary and
   *  linked ones). */
  maxEnvelopesPerDeliver: SECURE_LIMITS.maxLinkedDevices + 1,
  /** Deliveries one sender may make to one Vault in `rateWindowMs`. */
  maxDeliveriesPerWindow: 600,
  /** Ciphertext bytes (base64) one sender may deliver in `rateWindowMs`. */
  maxBytesPerWindow: 8 * 1024 * 1024,
  rateWindowMs: 10 * 60 * 1000,
  /** Rows one sender may have waiting in one Vault. */
  maxRowsPerSender: 5_000,
  /** Ciphertext bytes (base64) the whole mailbox may hold. */
  maxMailboxBytes: 256 * 1024 * 1024,
  /** Links open at once from people who come only to deliver mail. */
  maxMailLinks: 50,
  /** The same, from one person (their phone and a few browsers). */
  maxMailLinksPerUser: 4,
  /** A row never collected is deleted after this, as the server's mailbox. */
  mailboxTtlMs: SECURE_LIMITS.mailboxTtlMs,
  /** Muted chats one fetch may name. */
  maxMutedChats: 1_000,
  /** How often the runner sweeps expired rows. */
  sweepEveryMs: 60 * 60 * 1000,
  /** Rows in one fetch page. */
  fetchPage: 200,
  /** A device's fetch or ack signature is good this long either side of the
   *  runner's clock. */
  authSkewMs: 5 * 60 * 1000,
  /** Wakes one runner may ask the server for in a minute. */
  maxWakesPerMinute: 120,
  /** Connecting ahead (secureEngine: warmVaults): the newest chats looked
   *  at, and the most Vaults one device dials before any chat is opened. */
  warmChats: 10,
  warmRunners: 3
} as const;

/**
 * Where a person's secure chat mail goes: their Vault (`runnerId` and the
 * runner's mailbox key) or, with both null, our server's mailbox. Signed by
 * the person's primary device, so our server cannot point a Vault user's
 * mail at itself or at another runner. `version` only goes up: a sender
 * refuses an older one than it has seen.
 */
export interface SecureVaultAddress {
  userId: number;
  version: number;
  runnerId: number | null;
  /** The runner's mailbox key (Ed25519, unpadded base64): the runner proves
   *  it holds it when a sender connects and when it takes a delivery. */
  mailKey: string | null;
  /** The primary's signature over secureVaultAddressSigningText. */
  signature: string;
  signedByDeviceId: number;
}

/** The exact text the primary signs for its person's Vault address. */
export const secureVaultAddressSigningText = (
  userId: number,
  version: number,
  runnerId: number | null,
  mailKey: string | null
): string =>
  `factiii-vault-address:v1|${userId}|${version}|${runnerId ?? 'server'}|${mailKey ?? ''}`;

/** The DTLS certificate fingerprint a session description names
 *  (`a=fingerprint:sha-256 AB:CD:…`), as `sha-256 AB:CD:…`. Null when it
 *  names none, or names two that differ. WebRTC refuses a DTLS handshake
 *  whose certificate does not match the description it was given, so this
 *  is the certificate at that end of the link. */
export function sdpFingerprint(sdp: string | null | undefined): string | null {
  const found = new Set<string>();
  for (const [, algorithm, value] of (sdp ?? '').matchAll(
    /^a=fingerprint:(\S+)[ \t]+([0-9A-Fa-f:]+)[ \t]*\r?$/gm
  )) {
    if (algorithm && value) {
      found.add(`${algorithm.toLowerCase()} ${value.toUpperCase()}`);
    }
  }
  const [only] = [...found];
  return found.size === 1 && only ? only : null;
}

/** The two certificates of one link to a Vault, each as sdpFingerprint
 *  gives it: the runner's, and that of the device that dialled. */
export interface SecureVaultLinkPrints {
  runner: string;
  peer: string;
}

/** The text a runner signs with its mailbox key when a device says hello:
 *  it is the Vault the address names, for this owner, now (`nonce`), **on
 *  this link**. Each side fills `link` from what its own WebRTC stack was
 *  given: the runner signs its own certificate and the caller's as it took
 *  it from the offer, and the device checks the signature against the
 *  certificate in the answer it took and its own. Someone in the middle of
 *  the handshake (our server is the one that could be) has to give each
 *  side a certificate of its own, so the two never agree and the hello does
 *  not verify. v1 signed the nonce alone. */
export const secureVaultHelloSigningText = (
  ownerUserId: number,
  nonce: string,
  link: SecureVaultLinkPrints
): string =>
  `factiii-vault-hello:v2|${ownerUserId}|${nonce}|${link.runner}|${link.peer}`;

/** The text a runner signs once it has stored a delivery: `digest` is
 *  secureVaultDigestText's SHA-256 (hex), so a receipt is for exactly these
 *  ciphertexts. */
export const secureVaultReceiptSigningText = (
  ownerUserId: number,
  deliveryId: string,
  digest: string
): string => `factiii-vault-receipt:v1|${ownerUserId}|${deliveryId}|${digest}`;

/** What a delivery's digest is taken over: every envelope, in order. */
export const secureVaultDigestText = (
  envelopes: readonly SecureEnvelopeInput[]
): string =>
  envelopes.map((e) => `${e.deviceId}:${e.type}:${e.body}`).join('\n');

/** The text a recipient's device signs to read or empty its Vault mailbox.
 *  Bound to the runner's key, the action and the time. */
export const secureVaultAuthSigningText = (
  userId: number,
  deviceId: number,
  mailKey: string,
  action: 'fetch' | 'ack' | 'setup',
  at: number
): string =>
  `factiii-vault-auth:v1|${userId}|${deviceId}|${mailKey}|${action}|${at}`;

/** A recipient's device, as it proves itself to its own Vault. */
export interface SecureVaultDeviceAuth {
  deviceId: number;
  curve25519: string;
  ed25519: string;
  /** A linked device: the primary's link signature (e2eeLinkSigningText). */
  linkSignature?: string;
  /** ms, the device's clock. */
  at: number;
  /** The device's signature over secureVaultAuthSigningText. */
  signature: string;
}

/** `mailHello`: the runner proves it is the Vault. */
export interface SecureVaultHello {
  payload: { nonce: string };
  result: {
    ownerUserId: number;
    mailKey: string;
    signature: string;
    /** Whether the owner has Vault delivery on at this runner. */
    enabled: boolean;
  };
}

/** `mailSetup`: the owner's primary turns Vault delivery on or off here and
 *  names itself (the runner checks later fetches against it). */
export interface SecureVaultSetup {
  payload: {
    userId: number;
    enabled: boolean;
    primary: { deviceId: number; curve25519: string; ed25519: string };
    /** The primary's self-signature over e2eeDeviceSigningText. */
    primarySignature: string;
    at: number;
    /** The primary's signature over secureVaultAuthSigningText('setup'). */
    signature: string;
  };
  result: { mailKey: string; enabled: boolean };
}

/** `mailDeliver`: ciphertexts for the owner's devices. */
export interface SecureVaultDeliver {
  payload: {
    /** Client-made, random: the receipt names it. */
    deliveryId: string;
    senderDeviceId: number;
    senderCurve25519: string;
    chatId?: string;
    envelopes: SecureEnvelopeInput[];
    notify: boolean;
  };
  result: { stored: number; receipt: string };
}

export interface SecureVaultFetch {
  payload: {
    auth: SecureVaultDeviceAuth;
    cursor?: number;
    /** The chats its owner muted: the runner asks for no push for them, so
     *  the server never learns which chat a wake was for. */
    muted?: string[];
  };
  result: { rows: SecureMailboxRow[]; nextCursor: number | null };
}

export interface SecureVaultAck {
  payload: { auth: SecureVaultDeviceAuth; ids: number[] };
  result: { deleted: number };
}

/** `mailStatus` (owner): what the settings screen shows. */
export interface SecureVaultStatus {
  payload: Record<string, never>;
  result: {
    /** False on a runner whose Node has no SQLite (older than 22.13). */
    available: boolean;
    enabled: boolean;
    mailKey: string | null;
    waiting: number;
    bytes: number;
  };
}

/** Why a runner refused mail, in words the sender's outbox can act on. */
export const VAULT_MAIL_OFF = 'This Vault is not taking messages.';
export const VAULT_MAIL_NOT_MEMBER =
  'This Vault takes messages only from people in a chat with its owner.';
export const VAULT_MAIL_BUSY =
  'This Vault is taking too many messages right now. Try again soon.';
export const VAULT_MAIL_FULL = 'This Vault’s mailbox is full.';
/** No certificate fingerprints could be read for a link, at either end. */
export const VAULT_MAIL_UNBOUND =
  'This link cannot be checked against the Vault’s key, so no mail goes over it.';
/** The server's refusal of a mailbox row for a Vault user, unless the person
 *  sending chose the server for that message (`vaultChoice`). */
export const SECURE_VAULT_ONLY =
  'This person’s messages go only through their Vault.';
