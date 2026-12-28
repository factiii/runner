import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { DEV_AI } from '@shared/all/helpers/board-agent-core/ops-identity';

import type { DoctorHost } from '../doctor';
import { aiAccountChecks, aiPfAnchor, aiPfNames, aiPfPlist, foreignDebugPorts, ncReached } from './network';
import { aiAccountSetupScript } from './setup';

// The AI account's network wall and its doctor rows (plan stage 3). Nothing
// here touches pf: the anchor is read as text, the doctor runs on a fake host.

describe('the pf anchor', () => {
  it('blocks what the AI account opens to the tailnet and the LAN, never loopback or replies', () => {
    assert.equal(
      aiPfAnchor(),
      `# Written by factiii-runner ai-account setup-script (.specs/ai-account.md "Network").
# factiii-ai opens nothing to the tailnet or the LAN; replies and loopback pass.
table <tailnet> const { 100.64.0.0/10, fd7a:115c:a1e0::/48 }
table <lan> const { 10.0.0.0/8, 169.254.0.0/16, 172.16.0.0/12, 192.168.0.0/16, fc00::/7, fe80::/10 }
block drop out quick on ! lo0 proto tcp from any to { <tailnet>, <lan> } user factiii-ai flags S/SA
block drop out quick on ! lo0 proto udp from any to <tailnet> user factiii-ai
# UDP to LAN ports below 32768 (DNS, SSDP, NAT-PMP, mDNS); the ephemeral ones
# above stay open for WebRTC with a phone on the same Wi-Fi.
block drop out quick on ! lo0 proto udp from any to <lan> port < 32768 user factiii-ai
`
    );
    assert.deepEqual(aiPfNames(DEV_AI), {
      anchor: 'com.apple/factiii-dev-ai',
      file: '/etc/pf.anchors/com.factiii.dev-ai',
      label: 'com.factiii.dev-ai.pf'
    });
  });

  it('is installed by the setup script, loaded now and by a root daemon at boot', () => {
    const script = aiAccountSetupScript({ owner: 'jon', ownerUid: 501, program: ['/usr/local/bin/node', 'cli.js'] });
    assert.ok(script.includes(aiPfAnchor()));
    assert.match(script, /^\/sbin\/pfctl -q -a com\.apple\/factiii-ai -f \/etc\/pf\.anchors\/com\.factiii\.ai && /m);
    assert.match(script, /launchctl bootstrap system \/Library\/LaunchDaemons\/com\.factiii\.ai\.pf\.plist/);
    const plist = aiPfPlist();
    assert.match(plist, /<key>UserName<\/key><string>root<\/string>/);
    assert.match(plist, /<key>StartInterval<\/key><integer>300<\/integer>/);
    assert.match(plist, /Status: Enabled' \|\| \/sbin\/pfctl -q -E/);
  });
});

describe('doctor rows as the AI account', () => {
  it('reads nc: connected or refused reached the host, a timeout did not', () => {
    assert.equal(ncReached('Connection to 100.100.100.100 port 53 [tcp/domain] succeeded!'), true);
    assert.equal(ncReached('nc: connectx to 192.168.1.1 port 53 (tcp) failed: Connection refused'), true);
    assert.equal(ncReached('nc: connectx to 100.85.155.18 port 2222 (tcp) failed: Operation timed out'), false);
  });

  it("finds another account's Chrome with a debugging port, not its own or a child", () => {
    const ps = [
      '  401 47475 /x/chrome-headless-shell --remote-debugging-port=20136 --user-data-dir=/q',
      '  501   900 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome --remote-debugging-port=9222',
      '  501   901 /Applications/Google Chrome.app/Contents/Frameworks/Helper --type=renderer --remote-debugging-port=9222',
      '  501   902 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome --remote-debugging-pipe'
    ].join('\n');
    assert.deepEqual(foreignDebugPorts(ps, 401), [{ uid: 501, pid: 900, port: '9222' }]);
  });

  const host = (out: Record<string, { code: number; output: string }>, user = 'factiii-dev-ai'): DoctorHost =>
    ({
      platform: 'darwin',
      user,
      run: async (bin: string, args: string[]) => out[[bin, ...args].join(' ')] ?? { code: 0, output: '' }
    }) as unknown as DoctorHost;
  const timedOut = { code: 1, output: 'failed: Operation timed out' };
  const route = { 'route -n get default': { code: 0, output: '    gateway: 192.168.1.1' } };

  it('is met when the rule is installed and nothing private answers', async () => {
    const [net] = aiAccountChecks(
      host({ ...route, '/usr/bin/nc -z -v -G 3 100.100.100.100 53': timedOut, '/usr/bin/nc -z -v -G 3 192.168.1.1 53': timedOut })
    );
    assert.deepEqual(await net.check(), { state: 'met', detail: 'Blocked by com.factiii.dev-ai.pf.' });
  });

  it('is unmet when the daemon is missing or the LAN answers', async () => {
    const [missing] = aiAccountChecks(host({ 'launchctl print system/com.factiii.dev-ai.pf': { code: 113, output: '' } }));
    assert.match((await missing.check()).detail, /is not installed/);
    const [lan] = aiAccountChecks(
      host({
        ...route,
        '/usr/bin/nc -z -v -G 3 100.100.100.100 53': timedOut,
        '/usr/bin/nc -z -v -G 3 192.168.1.1 53': { code: 0, output: 'succeeded!' }
      })
    );
    assert.deepEqual(await lan.check(), {
      state: 'unmet',
      detail: "This account reached the LAN (192.168.1.1). Factiii Desktop's Repair puts it back (one admin prompt)."
    });
  });

  it('adds nothing for the person or off a Mac', () => {
    assert.deepEqual(aiAccountChecks(host({}, 'jon')), []);
    assert.deepEqual(aiAccountChecks({ ...host({}), platform: 'linux' }), []);
  });
});
