import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { DEV_AI, PROD_AI } from '@shared/all/helpers/board-agent-core/ops-identity';

import type { PeerCheck } from '../ops/peer';
import {
  allowedCommand,
  callDesktopSocket,
  REFUSED_COMMAND,
  REFUSED_PEER,
  REFUSED_TOKEN,
  startDesktopSocket
} from './desktopSocket';
import { aiAccountRefusal, readAiAccountSettings, writeAiAccountSettings } from './settings';
import { aiAccountSetupScript, aiRunnerPlist, storeServicePlist } from './setup';

// The AI account (.specs/ai-account.md, plan stage 1). Nothing here creates a
// user: scripts are read as text, and desktop.sock runs on a temp socket with
// a stand-in peer check.

const PROGRAM = ['/Applications/Factiii.app/Contents/MacOS/Factiii', '/Applications/Factiii.app/Contents/Resources/runner/dist/cli.js'];

describe('ai-account.json', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-account-'));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('reads off unless it says on, and off beyond a Mac or without an identity', () => {
    assert.deepEqual(readAiAccountSettings(dir, 'darwin', PROD_AI), { enabled: false });
    fs.writeFileSync(path.join(dir, 'ai-account.json'), '{nope');
    assert.equal(readAiAccountSettings(dir, 'darwin', PROD_AI).enabled, false);
    writeAiAccountSettings(dir, { enabled: true, ownerUid: 501 });
    assert.deepEqual(readAiAccountSettings(dir, 'darwin', PROD_AI), { enabled: true, ownerUid: 501 });
    assert.equal(readAiAccountSettings(dir, 'linux', PROD_AI).enabled, false);
    assert.equal(readAiAccountSettings(dir, 'darwin', null).enabled, false);
  });

  it('refuses to start as the person, or beside the dev VM, once on', () => {
    assert.equal(aiAccountRefusal(dir, 'darwin', PROD_AI, 'jon'), null);
    writeAiAccountSettings(dir, { enabled: true });
    assert.match(aiAccountRefusal(dir, 'darwin', PROD_AI, 'jon') ?? '', /runs in the AI account factiii-ai/);
    assert.equal(aiAccountRefusal(dir, 'darwin', PROD_AI, 'factiii-ai'), null);
    fs.writeFileSync(path.join(dir, 'devvm.json'), JSON.stringify({ enabled: true }));
    assert.match(aiAccountRefusal(dir, 'darwin', PROD_AI, 'factiii-ai') ?? '', /ai-account\.json.*devvm\.json/);
  });
});

describe('the setup script', () => {
  it('makes a hidden account in its own group, never staff, home 0700, and its daemon', () => {
    const script = aiAccountSetupScript({ owner: 'jon', ownerUid: 501, program: PROGRAM });
    assert.match(script, /dscl \. -create \/Users\/factiii-ai PrimaryGroupID "\$ID"/);
    assert.match(script, /dscl \. -create \/Users\/factiii-ai IsHidden 1/);
    assert.match(script, /dscl \. -create \/Users\/factiii-ai Password '\*'/);
    assert.match(script, /dseditgroup -o edit -d factiii-ai -t user staff/);
    assert.match(script, /grep -qx staff; then echo "factiii-ai is still in staff\."/);
    assert.match(script, /install -d -o factiii-ai -g factiii-ai -m 0700 \/Users\/factiii-ai /);
    assert.match(script, /dseditgroup -o edit -a factiii-ai -t user factiii\n/);
    assert.match(script, /install -d -o factiii-ai -g factiii -m 0750 \/private\/var\/factiii-ai-run/);
    assert.match(script, /"ownerUid": 501/);
    assert.match(script, /launchctl bootstrap system \/Library\/LaunchDaemons\/com\.factiii\.ai\.runner\.plist/);
    assert.doesNotMatch(script, /-a factiii-ai -t user (staff|admin)/);
  });

  it("runs the daemon as the account, on the app's runner, Dev with its own folder", () => {
    const plist = aiRunnerPlist({ program: PROGRAM, env: { ELECTRON_RUN_AS_NODE: '1' } });
    assert.match(plist, /<key>UserName<\/key><string>factiii-ai<\/string>/);
    assert.match(plist, /<string>ai-account<\/string>\n {4}<string>serve<\/string>/);
    assert.match(plist, /<key>HOME<\/key><string>\/Users\/factiii-ai<\/string>/);
    assert.doesNotMatch(plist, /FACTIII_RUNNER_DIR/);
    assert.match(plist, /<key>SessionCreate<\/key><true\/>/);
    const dev = aiAccountSetupScript({ owner: 'jon', ownerUid: 501, program: PROGRAM, identity: DEV_AI });
    assert.match(dev, /<key>FACTIII_RUNNER_DIR<\/key><string>\/Users\/factiii-dev-ai\/\.factiii-runner-dev<\/string>/);
    assert.match(dev, /-a factiii-dev-ai -t user factiii-dev\n/);
    assert.doesNotMatch(dev, /factiii-ai\b|com\.factiii\.ai\.|factiii-ops/);
  });

  it('puts the store service in the protected account: the person without ops, ops with it', () => {
    const off = aiAccountSetupScript({ owner: 'jon', ownerUid: 501, program: PROGRAM, identity: DEV_AI });
    assert.match(off, /install -d -o jon -g factiii-dev -m 0750 \/private\/var\/factiii-dev-ops-run /);
    assert.match(off, /install -d -o jon -g factiii-dev -m 1730 \/private\/var\/factiii-dev-ops-run\/peer/);
    assert.match(off, /launchctl bootstrap system \/Library\/LaunchDaemons\/com\.factiii\.dev-store\.plist/);
    const offPlist = storeServicePlist({ program: PROGRAM, identity: DEV_AI, owner: 'jon', ownerUid: 501, opsOn: false });
    assert.match(offPlist, /<key>UserName<\/key><string>jon<\/string>/);
    assert.match(offPlist, /<string>store<\/string>\n {4}<string>serve<\/string>\n {4}<string>--with-ops<\/string>/);
    assert.match(offPlist, /<key>FACTIII_RUNNER_DIR<\/key><string>\/Users\/jon\/\.factiii-runner-dev<\/string>/);
    const on = aiAccountSetupScript({ owner: 'jon', ownerUid: 501, program: PROGRAM, opsOn: true });
    assert.match(on, /install -d -o factiii-ops -g factiii -m 0750 \/private\/var\/factiii-ops-run /);
    assert.match(on, /<key>Label<\/key><string>com\.factiii\.ops\.store<\/string>/);
    assert.match(on, /<key>UserName<\/key><string>factiii-ops<\/string>/);
    assert.match(on, /<string>--owner-uid<\/string>\n {4}<string>501<\/string>/);
    assert.match(on, /install -d -o factiii-ops -g factiii-ops -m 0700 \/private\/var\/factiii-ops\/\.factiii-runner \/private\/var\/factiii-ops\/\.factiii-runner\/logs/);
    assert.doesNotMatch(off, /install -d -o jon -g jon/);
    assert.match(on, /launchctl kickstart -k system\/com\.factiii\.ops /);
    assert.doesNotMatch(off, /kickstart/);
    // One store service at a time: turning ops on retires the person's.
    assert.match(on, /launchctl bootout system\/com\.factiii\.store 2>\/dev\/null \|\| true\nrm -f \/Library\/LaunchDaemons\/com\.factiii\.store\.plist/);
    assert.match(off, /rm -f \/Library\/LaunchDaemons\/com\.factiii\.dev-ops\.store\.plist/);
  });

  it('refuses an owner it may not name', () => {
    for (const owner of ['factiii-ai', 'factiii-ops', 'root; rm', '']) {
      assert.throws(() => aiAccountSetupScript({ owner, ownerUid: 501, program: PROGRAM }));
    }
    assert.throws(() => aiAccountSetupScript({ owner: 'jon', ownerUid: 0, program: PROGRAM }));
  });
});

describe('desktop.sock', () => {
  it('takes only the commands Desktop runs, with their own flags', () => {
    assert.ok(allowedCommand(['doctor', '--json', '--no-fix']));
    assert.ok(allowedCommand(['connect', '--name', 'mini', '--json', '--server', 'https://api.factiii.com']));
    assert.ok(allowedCommand(['service', 'status', '--json']));
    assert.ok(allowedCommand(['service', 'hand-back']));
    assert.ok(!allowedCommand(['service', 'install']));
    assert.ok(!allowedCommand(['start']));
    assert.ok(!allowedCommand(['doctor', '--fix']));
    assert.ok(!allowedCommand(['connect', '--name', '--json']));
    assert.ok(!allowedCommand(['secrets', 'get', 'X']));
    assert.ok(!allowedCommand('doctor'));
  });

  let dir: string;
  let close: (() => Promise<void>) | null = null;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join('/tmp', 'ds-'));
  });
  afterEach(async () => {
    await close?.();
    close = null;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  /** A peer check that passes only when the client wrote `who`. */
  const peer = (allowed: string): PeerCheck => ({
    challenge: () => 'a'.repeat(64),
    verify: async () => {
      if (fs.readFileSync(path.join(dir, 'who'), 'utf-8') !== allowed) throw new Error('not allowed');
      return { uid: 501 };
    }
  });
  const call = (args: string[], token: string, who: string, timeoutMs?: number) => {
    let out = '';
    return callDesktopSocket({
      socketPath: path.join(dir, 's'),
      peerDir: dir,
      token,
      args,
      timeoutMs,
      out: (t) => {
        out += t;
      },
      answer: async () => fs.writeFileSync(path.join(dir, 'who'), who)
    }).then((code) => ({ code, out }));
  };

  it('runs an allowed command for the person with the token, and refuses the rest', async () => {
    const ran: string[][] = [];
    const server = await startDesktopSocket({
      socketPath: path.join(dir, 's'),
      peer: peer('person'),
      token: 't0ken',
      run: async (args, out) => {
        ran.push(args);
        out('{"ok":true}\n');
        return 3;
      }
    });
    close = server.close;
    assert.deepEqual(await call(['status', '--json'], 't0ken', 'person'), { code: 3, out: '{"ok":true}\n' });
    await assert.rejects(call(['status'], 't0ken', 'ai'), { message: REFUSED_PEER });
    await assert.rejects(call(['status'], 'wrong', 'person'), { message: REFUSED_TOKEN });
    await assert.rejects(call(['service', 'install'], 't0ken', 'person'), { message: REFUSED_COMMAND });
    assert.deepEqual(ran, [['status', '--json']]);
  });

  it('gives up on a command that never answers, saying which', async () => {
    const server = await startDesktopSocket({
      socketPath: path.join(dir, 's'),
      peer: peer('person'),
      token: 't0ken',
      run: () => new Promise(() => undefined)
    });
    close = server.close;
    await assert.rejects(call(['status'], 't0ken', 'person', 300), /"status" got no answer/);
  });
});
