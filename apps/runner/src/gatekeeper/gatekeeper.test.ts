import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

import { DEV_AI } from '@shared/all/helpers/board-agent-core/ops-identity';

import type { PeerCheck } from '../ops/peer';
import { aiAccountSetupScript } from '../aiAccount/setup';
import { CALENDAR_NOT_ALLOWED, type Calfree } from './calendar';
import { calendarWindow, freeSlots } from './rules';
import { callGatekeeper, GATEKEEPER_UNREACHABLE, readAudit, startGatekeeper } from './serve';

// The gatekeeper (.specs/ai-account.md "Gatekeeper"): fixed rules, a temp
// gatekeeper.sock with a stand-in peer check and calendar, and the setup
// script's block.

const H = 3600_000;
const NOW = Date.parse('2027-01-04T08:00:00Z');

describe('gatekeeper rules', () => {
  it('lets only busy and free blocks out, merged and clipped to the window', () => {
    const w = calendarWindow({ from: '2027-01-04T09:00:00Z', to: '2027-01-04T17:00:00Z', minMinutes: 60 }, NOW);
    const s = (iso: string) => Date.parse(iso) / 1000;
    // A third field (a title, if calfree ever printed one) is refused outright.
    assert.throws(() => freeSlots([[s('2027-01-04T10:00:00Z'), s('2027-01-04T11:00:00Z'), 'Dentist']], w));
    const out = freeSlots(
      [
        [s('2027-01-04T08:00:00Z'), s('2027-01-04T09:30:00Z')],
        [s('2027-01-04T12:00:00Z'), s('2027-01-04T13:00:00Z')],
        [s('2027-01-04T12:30:00Z'), s('2027-01-04T14:00:00Z')],
        [s('2027-01-04T15:00:00Z'), s('2027-01-04T15:30:00Z')]
      ],
      w
    );
    assert.deepEqual(out.busy, [
      { start: '2027-01-04T09:00:00.000Z', end: '2027-01-04T09:30:00.000Z' },
      { start: '2027-01-04T12:00:00.000Z', end: '2027-01-04T14:00:00.000Z' },
      { start: '2027-01-04T15:00:00.000Z', end: '2027-01-04T15:30:00.000Z' }
    ]);
    // 14:00-15:00 is exactly an hour; 15:30-17:00 too.
    assert.deepEqual(out.free, [
      { start: '2027-01-04T09:30:00.000Z', end: '2027-01-04T12:00:00.000Z' },
      { start: '2027-01-04T14:00:00.000Z', end: '2027-01-04T15:00:00.000Z' },
      { start: '2027-01-04T15:30:00.000Z', end: '2027-01-04T17:00:00.000Z' }
    ]);
    assert.deepEqual(Object.keys(out).sort(), ['busy', 'free', 'from', 'to']);
  });

  it('bounds the window', () => {
    assert.equal(calendarWindow({}, NOW).to - NOW, 7 * 24 * H);
    assert.throws(() => calendarWindow({ from: '2027-01-04T09:00:00Z', to: '2027-03-01T09:00:00Z' }, NOW), /31 days/);
    assert.throws(() => calendarWindow({ from: '2026-01-04T09:00:00Z', to: '2026-01-05T09:00:00Z' }, NOW), /between/);
    assert.throws(() => calendarWindow({ from: '2027-01-04T09:00:00Z', to: '2027-01-04T08:00:00Z' }, NOW), /after/);
    assert.throws(() => calendarWindow({ calendar: 'Work' }, NOW));
  });
});

describe('gatekeeper.sock', () => {
  const dir = fs.mkdtempSync('/tmp/gate-');
  const peerDir = path.join(dir, 'peer');
  const socketPath = path.join(dir, 'gatekeeper.sock');
  const tokenFile = path.join(dir, 'gatekeeper.token');
  const sock = { socketPath, peerDir, tokenFile };
  const AI_UID = 401;
  let caller = AI_UID;
  let allowed = true;
  const peer: PeerCheck = {
    challenge: () => 'a'.repeat(64),
    verify: async (nonce) => {
      fs.rmSync(path.join(peerDir, nonce));
      if (caller !== AI_UID) throw new Error(`uid ${caller} is not allowed`);
      return { uid: caller };
    }
  };
  const calendar: Calfree = {
    status: async () => 'full',
    request: async () => 'full',
    busy: async (from) => {
      if (!allowed) throw new Error(CALENDAR_NOT_ALLOWED);
      return [[from / 1000 + 3600, from / 1000 + 7200]];
    }
  };
  let server: { close: () => Promise<void> };
  const ctx = { board: 'demo', session: 's1' };

  before(async () => {
    fs.mkdirSync(peerDir);
    fs.writeFileSync(tokenFile, 'c'.repeat(64));
    server = await startGatekeeper({ configDir: dir, socketPath, token: 'c'.repeat(64), peer, aiUid: AI_UID, calendar, log: () => undefined });
  });
  after(async () => {
    await server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('answers calendar-free with times only, and writes an audit line', async () => {
    const out = (await callGatekeeper(sock, 'calendar-free', { args: { minMinutes: 30 }, ctx })) as Record<string, unknown>;
    assert.deepEqual(Object.keys(out).sort(), ['busy', 'free', 'from', 'to']);
    assert.equal((out.busy as unknown[]).length, 1);
    const last = readAudit(dir).at(-1)!;
    assert.equal(last.op, 'calendar-free');
    assert.equal(last.board, 'demo');
    assert.match(last.result, /1 busy, 2 free/);
  });

  it('refuses a call outside the API, another uid, and a bad window, each in the audit', async () => {
    await assert.rejects(callGatekeeper(sock, 'mail-read', { args: {}, ctx }), new RegExp(GATEKEEPER_UNREACHABLE.slice(0, 30)));
    assert.equal(readAudit(dir).at(-1)!.op, 'mail-read');
    assert.equal(readAudit(dir).at(-1)!.refused, true);
    await assert.rejects(callGatekeeper(sock, 'calendar-free', { args: { from: 'yesterday' }, ctx }));
    assert.equal(readAudit(dir).at(-1)!.refused, true);
    allowed = false;
    await assert.rejects(callGatekeeper(sock, 'calendar-free', { args: {}, ctx }), /calendar-allow/);
    allowed = true;
    caller = 501;
    await assert.rejects(callGatekeeper(sock, 'calendar-free', { args: {}, ctx }), /only the AI account/);
    caller = AI_UID;
  });
});

describe('gatekeeper setup', () => {
  it('makes the share group, the 2750 shared folder, the run dir and the LaunchAgent', () => {
    const script = aiAccountSetupScript({ owner: 'jon', ownerUid: 501, program: ['/usr/local/bin/node', '/x/cli.js'], identity: DEV_AI });
    assert.match(script, /dscl \. -create \/Groups\/factiii-dev-share\n/);
    assert.match(script, /dseditgroup -o edit -a factiii-dev-ai -t user factiii-dev-share/);
    assert.match(script, /install -d -o jon -g factiii-dev-share -m 2750 "\/Users\/Shared\/Factiii Dev Shared"/);
    assert.match(script, /install -d -o jon -g factiii-dev-share -m 0750 \/private\/var\/factiii-dev-ai-gate/);
    assert.match(script, /<string>gatekeeper<\/string>\n {4}<string>serve<\/string>/);
    assert.match(script, /launchctl bootstrap gui\/501 \/Users\/jon\/Library\/LaunchAgents\/com\.factiii\.dev-ai\.gatekeeper\.plist/);
  });
});
