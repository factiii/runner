import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

import type { RunnerVaultFile } from '@shared/all/domains/electron';
import type { VouchedScope } from '@shared/all/helpers/board-agent-core/runner-access';
import {
  signStoreTicket,
  STORE_CHANNEL_GONE,
  STORE_TICKET_TTL_MS,
  type StoreSealedFrame,
  type StoreSealedReply
} from '@shared/all/helpers/storeChannel';

import type { PeerCheck } from '../ops/peer';
import type { AskEngines } from '../vault/ask';
import type { CategorizeEngines } from '../vault/categorize';
import type { Embedder } from '../vault/embedder';
import { VAULT_ENGINE_PACKAGE } from '../vault/engine';
import { NO_GRANT, VAULT_NEVER_AGENTS } from './agentTools';
import { BAD_TICKET, NOT_OPENED, REPLAYED } from './channel';
import { connectStore, remoteDaemonVault, type RemoteDaemonVault } from './client';
import { REFUSED_OWNER, REFUSED_PEER, REFUSED_TOKEN, STORE_UNREACHABLE } from './protocol';
import { startStoreService } from './serve';

// The device's half of the store channel, the apps' own module
// (shared/utils/helpers/storeChannel.ts, type-checked there): loaded by path,
// as the runner's tsconfig keeps to src/. The types are the parts used here.
// The public mirror ships no shared/utils (public-mirror.mjs DENY), so there
// the "store channel" tests that need it are skipped; the monorepo runs them.
const DEVICE_HALF = path.resolve(__dirname, '../../../../shared/utils/helpers/storeChannel');
const hasDeviceHalf = fs.existsSync(`${DEVICE_HALF}.ts`);
type StoreTicketSource = (channelKey: string) => Promise<{ publicKey: string; ticket: string } | null>;
type DeviceSession = { sid: string; ticket: string | null };
type DataChannelInterface = object;
const device = (hasDeviceHalf ? require(DEVICE_HALF) : {}) as {
  noteStoreRunner: (channel: DataChannelInterface, source: StoreTicketSource) => void;
  openStoreSession: (source: StoreTicketSource) => Promise<DeviceSession | null>;
  sealStoreCall: (session: DeviceSession, action: string, payload: unknown) => StoreSealedFrame;
  openStoreAnswer: (session: DeviceSession, n: number, reply: StoreSealedReply) => unknown;
  storeCall: (
    channel: DataChannelInterface,
    action: string,
    payload: unknown,
    send: (frame: StoreSealedFrame) => Promise<StoreSealedReply>,
    forward: () => Promise<unknown>
  ) => Promise<unknown>;
  STORE_ANSWER_BAD: string;
};
const { noteStoreRunner, openStoreAnswer, openStoreSession, sealStoreCall, STORE_ANSWER_BAD, storeCall } = device;

// The store service (.specs/ai-account.md "Store service", plan stage 2a/2b):
// the real stores behind a temp store.sock, with a stand-in peer check that
// says which uid is calling, and the runner's side as the daemon builds it.

const RUNNER_UID = 401;
const PERSON_UID = 501;
const OWNER = { role: 'owner' as const, userId: '1', name: 'Owner' };
const ROOT_MODULES = path.resolve(__dirname, '../../../../node_modules');
// /tmp: a macOS per-user tmpdir is too long for a socket path.
const dir = fs.mkdtempSync('/tmp/store-svc-');
const configDir = path.join(dir, 'runner');
const peerDir = path.join(dir, 'peer');
const socketPath = path.join(dir, 'store.sock');
const TOKEN = 'a'.repeat(64);

/** Who the next connection is: the stand-in for the challenge file's owner. */
let caller: number = RUNNER_UID;
const peer: PeerCheck = {
  challenge: () => randomBytes(32).toString('hex'),
  verify: async (nonce) => {
    fs.rmSync(path.join(peerDir, nonce));
    if (caller !== RUNNER_UID && caller !== PERSON_UID) throw new Error('not allowed');
    return { uid: caller };
  }
};

const embedder: Embedder = {
  state: () => 'missing',
  embed: () => Promise.reject(new Error('No embedder.')),
  read: () => Promise.reject(new Error('No embedder.')),
  stop: () => undefined
};
const notHere = () => Promise.reject(new Error('runs on the runner side'));
/** The service's own half: Ollama. The CLIs must never run here. */
const serviceAsk: AskEngines = {
  ollamaModels: async () => [],
  ollamaTakesTools: async () => false,
  clis: notHere,
  ollama: notHere,
  cli: notHere
};
const serviceCategorize: CategorizeEngines = { models: async () => ({ ollama: [], cli: [] }), ask: notHere };

/** The runner side's CLIs, where the sign-ins are: what the service called back. */
const cliPrompts: string[] = [];
const runnerAsk: AskEngines = {
  ...serviceAsk,
  clis: async () => ['claude'],
  signedIn: async () => true,
  cli: async (_engine, prompt, _mcp, onText) => {
    cliPrompts.push(prompt);
    onText('<p>From the AI account.</p>');
    return '<p>From the AI account.</p>';
  }
};

let service: { close: () => Promise<void> };
let remote: RemoteDaemonVault;
const members: string[][] = [];

const startService = () =>
  startStoreService({
    configDir,
    socketPath,
    token: TOKEN,
    peer,
    runnerUid: RUNNER_UID,
    personUid: PERSON_UID,
    localAsk: serviceAsk,
    localCategorize: serviceCategorize,
    embedder,
    log: () => undefined
  });

const runnerSide = (ownerUserId = '1', token = TOKEN) =>
  remoteDaemonVault({
    socketPath,
    peerDir,
    token: () => token,
    ownerUserId,
    serverUrl: 'http://127.0.0.1:9',
    reverse: { onMembers: (m) => members.push(m), askEngines: runnerAsk, categorizeEngines: serviceCategorize },
    log: () => undefined
  });

async function add(name: string, body: string): Promise<RunnerVaultFile> {
  const bytes = Buffer.from(body);
  const { ticket } = (await remote.handle('vaultUploadStart', { name, size: bytes.length, contentType: 'text/plain', store: 'runner' }, OWNER)) as { ticket: string };
  const { file } = (await remote.handle('vaultWrite', { ticket, offset: 0, content: bytes.toString('base64'), last: true }, OWNER)) as { file: RunnerVaultFile };
  return file;
}

before(async () => {
  fs.mkdirSync(peerDir);
  // The engine as the Vault part installs it, here the workspace's own.
  const modules = path.join(configDir, 'parts', 'vault', 'engine', 'node_modules');
  fs.mkdirSync(path.join(modules, '@electric-sql'), { recursive: true });
  fs.symlinkSync(path.join(ROOT_MODULES, VAULT_ENGINE_PACKAGE), path.join(modules, VAULT_ENGINE_PACKAGE));
  service = await startService();
  remote = runnerSide();
});
after(async () => {
  await remote.close();
  await service.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('store.sock', () => {
  it('serves the stores to the runner side: upload, list, search', async () => {
    await remote.load();
    await add('Taxes/refund.txt', 'the refund is due in March');
    await add('Private/refund-diary.txt', 'a refund I never told anyone about');
    const listed = (await remote.handle('vaultFiles', { store: 'runner' }, OWNER)) as { files: RunnerVaultFile[] };
    assert.deepEqual(listed.files.map((f) => f.name).sort(), ['Private/refund-diary.txt', 'Taxes/refund.txt']);
    assert.ok(members.length > 0, 'the members list came with the connection');
  });

  it('checks the relay refusal again in the service, on the forwarded transport', async () => {
    await assert.rejects(remote.handle('vaultFiles', { store: 'runner' }, OWNER, 'socket'), /RELAY/);
  });

  it('runs a CLI Ask on the runner side, where its sign-in is', async () => {
    const { askId } = (await remote.handle('vaultAsk', { engine: 'claude', question: 'refund?', store: 'runner' }, OWNER)) as { askId: string };
    for (let i = 0; i < 200; i++) {
      const state = (await remote.handle('vaultAskPoll', { askId }, OWNER)) as { done: boolean; answer?: string };
      if (state.done) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(cliPrompts.length, 1);
  });

  it('refuses a wrong token, a wrong peer, and a runner paired to someone else', async () => {
    await assert.rejects(connectStore({ socketPath, peerDir, token: 'b'.repeat(64) }), new RegExp(REFUSED_TOKEN.replace(/[.()]/g, '\\$&')));
    caller = 999;
    await assert.rejects(connectStore({ socketPath, peerDir, token: TOKEN }), new RegExp(REFUSED_PEER.replace(/[.()]/g, '\\$&')));
    caller = RUNNER_UID;
    await assert.rejects(runnerSide('2').load(), new RegExp(REFUSED_OWNER.slice(0, 40)));
  });

  it('closes the connection on a call outside the caller’s set', async () => {
    caller = PERSON_UID;
    const person = await connectStore({ socketPath, peerDir, token: TOKEN });
    await assert.rejects(person.call('action', { action: 'vaultFiles', payload: {}, scope: OWNER }), new RegExp(STORE_UNREACHABLE.slice(0, 30)));
    caller = RUNNER_UID;
    const runner = await connectStore({ socketPath, peerDir, token: TOKEN, ownerUserId: '1' });
    await assert.rejects(runner.call('grants-set', { grants: { boards: {} } }), new RegExp(STORE_UNREACHABLE.slice(0, 30)));
  });
});

describe('store channel', { skip: !hasDeviceHalf && 'the device half (shared/utils) is not in the public mirror' }, () => {
  /** What Desktop reads as the person and publishes to Factiii. */
  let keys: { publicKey: string; ticketKey: string };
  const ticketFor = (scope: VouchedScope, channelKey: string, exp = Date.now() + STORE_TICKET_TTL_MS) =>
    signStoreTicket(Buffer.from(keys.ticketKey, 'base64'), { v: 1, runnerId: 5, channelKey, scope, exp });
  /** Factiii's runners.storeChannel, for a caller it vouches as `scope`. */
  const factiii = (scope: VouchedScope = OWNER): StoreTicketSource => async (channelKey: string) => ({ publicKey: keys.publicKey, ticket: ticketFor(scope, channelKey) });
  /** Every byte the runner in the AI account carried, both ways. */
  const relayed: string[] = [];
  /** The AI side as the daemon runs it: the forwarded scope is always the owner. */
  const relay = async (frame: StoreSealedFrame) => {
    relayed.push(JSON.stringify(frame));
    const reply = (await remote.handle('storeSealed', frame, OWNER)) as StoreSealedReply;
    relayed.push(JSON.stringify(reply));
    return reply;
  };
  const forwarded = () => Promise.reject(new Error('went unsealed'));
  const channelEsc = (text: string) => new RegExp(text.slice(0, 30).replace(/[.()]/g, '\\$&'));

  it('gives its keys to the person (Desktop), never to the AI account', async () => {
    caller = PERSON_UID;
    const person = await connectStore({ socketPath, peerDir, token: TOKEN });
    keys = (await person.call('channel-key')) as typeof keys;
    person.conn.destroy();
    caller = RUNNER_UID;
    assert.equal(Buffer.from(keys.publicKey, 'base64').length, 32);
    const runner = await connectStore({ socketPath, peerDir, token: TOKEN, ownerUserId: '1' });
    await assert.rejects(runner.call('channel-key'), channelEsc(STORE_UNREACHABLE));
  });

  it('lists Runner sealed end to end; the AI side carried only ciphertext', async () => {
    const channel = {} as DataChannelInterface;
    noteStoreRunner(channel, factiii());
    const listed = (await storeCall(channel, 'vaultFiles', { store: 'runner' }, relay, forwarded)) as { files: RunnerVaultFile[] };
    assert.ok(listed.files.some((f) => f.name === 'Taxes/refund.txt'));
    // A second call rides the same session, with no ticket.
    await storeCall(channel, 'vaultStatus', { store: 'runner' }, relay, forwarded);
    const carried = relayed.join('\n');
    for (const plain of ['refund', 'Taxes', 'vaultFiles', 'vaultStatus', '"runner"']) assert.ok(!carried.includes(plain), `the relay saw ${plain}`);
    assert.equal(relayed.filter((f) => f.includes('"ticket"')).length, 1);
  });

  it("runs with the ticket's scope, not the one the AI side forwards", async () => {
    const channel = {} as DataChannelInterface;
    const member: VouchedScope = { role: 'member', spaceSlugs: [], userId: '7', name: 'M' };
    noteStoreRunner(channel, factiii(member));
    // relay() forwards the owner; the service still answers as the member.
    await assert.rejects(storeCall(channel, 'vaultFiles', { store: 'runner' }, relay, forwarded), (err: Error) => !/went unsealed/.test(err.message));
  });

  it('refuses a session the AI side opens itself: no ticket, its own ticket, an expired or foreign-owner one', async () => {
    const own = await openStoreSession(async () => ({ publicKey: keys.publicKey, ticket: `${'0'.repeat(64)}.{}` }));
    await assert.rejects(relay(sealStoreCall(own!, 'vaultFiles', {})), channelEsc(BAD_TICKET));
    const none = await openStoreSession(async () => ({ publicKey: keys.publicKey, ticket: '' }));
    await assert.rejects(relay(sealStoreCall(none!, 'vaultFiles', {})), channelEsc(STORE_CHANNEL_GONE));
    const late = await openStoreSession(async (k: string) => ({ publicKey: keys.publicKey, ticket: ticketFor(OWNER, k, Date.now() - 1) }));
    await assert.rejects(relay(sealStoreCall(late!, 'vaultFiles', {})), channelEsc(BAD_TICKET));
    const other = await openStoreSession(factiii({ ...OWNER, userId: '2' }));
    await assert.rejects(relay(sealStoreCall(other!, 'vaultFiles', {})), channelEsc(BAD_TICKET));
    // A real ticket moved to another key does not open either.
    const real = await openStoreSession(factiii());
    const moved = await openStoreSession(async () => ({ publicKey: keys.publicKey, ticket: real!.ticket! }));
    await assert.rejects(relay(sealStoreCall(moved!, 'vaultFiles', {})), channelEsc(BAD_TICKET));
  });

  it('refuses a changed frame and a replayed one', async () => {
    const session = (await openStoreSession(factiii()))!;
    const frame = sealStoreCall(session, 'vaultFiles', { store: 'runner' });
    const bytes = Buffer.from(frame.box, 'base64');
    bytes[3] ^= 1;
    await assert.rejects(relay({ ...frame, box: bytes.toString('base64') }), channelEsc(NOT_OPENED));
    // The same counter under another n does not open either.
    await assert.rejects(relay({ ...frame, n: frame.n + 1 }), channelEsc(NOT_OPENED));
    openStoreAnswer(session, frame.n, await relay(frame));
    await assert.rejects(relay(frame), channelEsc(REPLAYED));
  });

  it('refuses an answer the AI side swapped, changed or replayed', async () => {
    const session = (await openStoreSession(factiii()))!;
    const a = sealStoreCall(session, 'vaultStatus', { store: 'runner' });
    const replyA = await relay(a);
    const b = sealStoreCall(session, 'vaultFiles', { store: 'runner' });
    const replyB = await relay(b);
    assert.throws(() => openStoreAnswer(session, a.n, replyB), { message: STORE_ANSWER_BAD });
    const changed = Buffer.from(replyA.box, 'base64');
    changed[0] ^= 1;
    assert.throws(() => openStoreAnswer(session, a.n, { ...replyA, box: changed.toString('base64') }), { message: STORE_ANSWER_BAD });
    openStoreAnswer(session, a.n, replyA);
    assert.throws(() => openStoreAnswer(session, a.n, replyA), { message: STORE_ANSWER_BAD });
  });

  it('opens a new session once when the service restarted', async () => {
    const channel = {} as DataChannelInterface;
    noteStoreRunner(channel, factiii());
    await storeCall(channel, 'vaultStatus', { store: 'runner' }, relay, forwarded);
    await service.close();
    service = await startService();
    const listed = (await storeCall(channel, 'vaultFiles', { store: 'runner' }, relay, forwarded)) as { files: RunnerVaultFile[] };
    assert.ok(listed.files.length > 0);
  });

  it('asks Factiii for a new ticket once when the service did not take the first', async () => {
    const channel = {} as DataChannelInterface;
    let asks = 0;
    // The first ticket is past its time when it arrives; the second is good.
    noteStoreRunner(channel, async (k: string) => ({
      publicKey: keys.publicKey,
      ticket: ticketFor(OWNER, k, asks++ === 0 ? Date.now() - 1 : undefined)
    }));
    const listed = (await storeCall(channel, 'vaultFiles', { store: 'runner' }, relay, forwarded)) as { files: RunnerVaultFile[] };
    assert.ok(listed.files.length > 0);
    assert.equal(asks, 2);
    // A ticket the service never takes fails after the one new ask.
    const stuck = {} as DataChannelInterface;
    asks = 0;
    noteStoreRunner(stuck, async (k: string) => {
      asks++;
      return { publicKey: keys.publicKey, ticket: ticketFor(OWNER, k, Date.now() - 1) };
    });
    await assert.rejects(storeCall(stuck, 'vaultFiles', {}, relay, forwarded), channelEsc(BAD_TICKET));
    assert.equal(asks, 2);
  });

  it('goes the forwarded way only when Factiii has no key', async () => {
    const channel = {} as DataChannelInterface;
    noteStoreRunner(channel, async () => null);
    assert.equal(await storeCall(channel, 'vaultFiles', {}, relay, async () => 'forwarded'), 'forwarded');
  });
});

describe('agent store tools', () => {
  const ctx = { board: 'b1', session: 's1', verified: true };

  it('finds nothing without a grant, and never reads the Vault', async () => {
    assert.deepEqual(await remote.agent('store_search', { query: 'refund' }, ctx), { text: NO_GRANT, isError: true });
    assert.deepEqual(await remote.agent('store_search', { query: 'refund', store: 'vault' }, ctx), { text: VAULT_NEVER_AGENTS, isError: true });
  });

  it('keeps to the folders granted the board, and writes an audit line per call', async () => {
    caller = PERSON_UID;
    const person = await connectStore({ socketPath, peerDir, token: TOKEN });
    await person.call('grants-set', { grants: { boards: { b1: { folders: ['/Taxes/'] } } } });
    assert.deepEqual(await person.call('grants-get'), { boards: { b1: { folders: ['Taxes'] } } });
    person.conn.destroy();
    caller = RUNNER_UID;

    const found = await remote.agent('store_search', { query: 'refund' }, ctx);
    const hits = JSON.parse(found.text) as { uploadId: string; name: string }[];
    assert.deepEqual(hits.map((h) => h.name), ['Taxes/refund.txt']);
    // No embedder here, so no ingest: the file's name stands for its text.
    const read = await remote.agent('store_read', { uploadId: hits[0]!.uploadId }, ctx);
    assert.equal(read.isError, false);
    assert.equal((JSON.parse(read.text) as { name: string }).name, 'Taxes/refund.txt');

    const listed = (await remote.handle('vaultFiles', { store: 'runner' }, OWNER)) as { files: RunnerVaultFile[] };
    const diary = listed.files.find((f) => f.name === 'Private/refund-diary.txt')!;
    const outside = await remote.agent('store_read', { uploadId: diary.id }, ctx);
    assert.equal(outside.isError, true);
    // Another board has no grant.
    assert.equal((await remote.agent('store_search', { query: 'refund' }, { ...ctx, board: 'b2' })).text, NO_GRANT);

    await new Promise((resolve) => setTimeout(resolve, 100));
    const audit = JSON.stringify(await remote.handle('vaultAudit', { op: 'list', store: 'runner' }, OWNER));
    assert.match(audit, /Agent on b1/);
    assert.match(audit, /refused/);
  });

  it('fails with the sentence, never a fallback, when the service is down', async () => {
    await service.close();
    await assert.rejects(remote.handle('vaultFiles', { store: 'runner' }, OWNER), new RegExp(STORE_UNREACHABLE.slice(0, 30)));
    service = await startService();
  });
});
