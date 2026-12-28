import { type AiIdentity, DEV_AI, PROD_AI } from '@shared/all/helpers/board-agent-core/ops-identity';

import type { Check, DoctorHost } from '../doctor';
import { renderLaunchDaemon } from '../ops/servers';

// The AI account's network wall (.specs/ai-account.md "Network", plan stage
// 3): a pf `user` rule keeps it off the tailnet and the LAN. Only what it
// opens is blocked (TCP `flags S/SA`), so replies to connections from those
// networks pass (phones reaching Metro), UDP to the LAN's ephemeral ports
// passes (WebRTC host candidates), and loopback stays open (store.sock
// is a socket file; the board MCP and dev servers are on 127.0.0.1).
//
// The anchor lives under `com.apple/`, which the stock /etc/pf.conf already
// evaluates, so pf.conf is never edited (macOS updates rewrite it). A root
// LaunchDaemon loads it at boot and again every 5 minutes, in case something
// reloaded pf.

/** Tailscale's ranges. */
const TAILNET = '100.64.0.0/10, fd7a:115c:a1e0::/48';
/** The private LAN ranges and link-local. A LAN on global IPv6 is not
 *  covered: its prefix is the ISP's. */
const LAN = '10.0.0.0/8, 169.254.0.0/16, 172.16.0.0/12, 192.168.0.0/16, fc00::/7, fe80::/10';

export function aiPfNames(id: AiIdentity = PROD_AI): { anchor: string; file: string; label: string } {
  const base = id.label.replace(/\.runner$/, '');
  return { anchor: `com.apple/${id.user}`, file: `/etc/pf.anchors/${base}`, label: `${base}.pf` };
}

export function aiPfAnchor(id: AiIdentity = PROD_AI): string {
  return `# Written by factiii-runner ai-account setup-script (.specs/ai-account.md "Network").
# ${id.user} opens nothing to the tailnet or the LAN; replies and loopback pass.
table <tailnet> const { ${TAILNET} }
table <lan> const { ${LAN} }
block drop out quick on ! lo0 proto tcp from any to { <tailnet>, <lan> } user ${id.user} flags S/SA
block drop out quick on ! lo0 proto udp from any to <tailnet> user ${id.user}
# UDP to LAN ports below 32768 (DNS, SSDP, NAT-PMP, mDNS); the ephemeral ones
# above stay open for WebRTC with a phone on the same Wi-Fi.
block drop out quick on ! lo0 proto udp from any to <lan> port < 32768 user ${id.user}
`;
}

/** Loads the anchor and makes sure pf is on (the stock Mac leaves it off). */
export function aiPfLoad(id: AiIdentity = PROD_AI): string {
  const { anchor, file } = aiPfNames(id);
  return `/sbin/pfctl -q -a ${anchor} -f ${file} && { /sbin/pfctl -s info | grep -q 'Status: Enabled' || /sbin/pfctl -q -E; }`;
}

export function aiPfPlist(id: AiIdentity = PROD_AI): string {
  const { label } = aiPfNames(id);
  return renderLaunchDaemon({
    label,
    user: 'root',
    group: 'wheel',
    program: ['/bin/sh', '-c', aiPfLoad(id)],
    run: { kind: 'interval', seconds: 300 },
    opsHome: '/var/root',
    log: `/var/log/${label}.log`
  });
}

/** The setup script's block: anchor file, LaunchDaemon, loaded now. */
export function aiPfScript(id: AiIdentity = PROD_AI): string {
  const { anchor, file, label } = aiPfNames(id);
  return `# The network wall: ${id.user} reaches the internet and its own loopback,
# never the tailnet or the LAN (pf anchor ${anchor}, reloaded by ${label}).
cat > ${file} <<'PF'
${aiPfAnchor(id)}PF
chown root:wheel ${file}
chmod 0644 ${file}
${aiPfLoad(id)}
/sbin/pfctl -a ${anchor} -s rules 2>/dev/null | grep -q 'user' || { echo "The network rule did not load (pfctl)." >&2; exit 1; }
cat > /Library/LaunchDaemons/${label}.plist <<'PLIST'
${aiPfPlist(id)}PLIST
chown root:wheel /Library/LaunchDaemons/${label}.plist
chmod 0644 /Library/LaunchDaemons/${label}.plist
launchctl bootout system/${label} 2>/dev/null || true
sleep 1
launchctl bootstrap system /Library/LaunchDaemons/${label}.plist || { echo "Could not install the network rule's daemon." >&2; exit 1; }
`;
}

// ── Doctor rows, read as the AI account ──

/** `nc -z -v` reached the host: it connected, or the host answered with a
 *  reset (a closed port is still a reachable host). A pf drop times out. */
export function ncReached(output: string): boolean {
  return /succeeded|Connection refused/i.test(output);
}

/** Another account's process listening for Chrome's DevTools protocol on a
 *  port: anything on this Mac, the AI account included, can drive it.
 *  `ps -axo uid=,pid=,command=` lines; Chrome's own children (`--type=`) and
 *  `--remote-debugging-pipe` (no port) are left out. */
export function foreignDebugPorts(psOutput: string, ownUid: number): { uid: number; pid: number; port: string }[] {
  const found: { uid: number; pid: number; port: string }[] = [];
  for (const line of psOutput.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (!m || Number(m[1]) === ownUid || / --type=/.test(m[3])) continue;
    const port = /--remote-debugging-port=(\d+)/.exec(m[3]);
    if (port) found.push({ uid: Number(m[1]), pid: Number(m[2]), port: port[1] });
  }
  return found;
}

const REPAIR = "Factiii Desktop's Repair puts it back (one admin prompt).";

/** Only when the runner runs as the AI account: elsewhere there is no wall. */
export function aiAccountChecks(host: DoctorHost): Check[] {
  const id = [PROD_AI, DEV_AI].find((i) => i.user === host.user);
  if (host.platform !== 'darwin' || !id) return [];
  const { label } = aiPfNames(id);
  const reaches = async (ip: string, port: string) =>
    ncReached((await host.run('/usr/bin/nc', ['-z', '-v', '-G', '3', ip, port])).output);
  return [
    {
      id: 'ai-network',
      title: 'AI account can’t reach the tailnet or the LAN',
      feature: 'keeps agents off prod and your other machines',
      required: false,
      async check() {
        if ((await host.run('launchctl', ['print', `system/${label}`])).code !== 0) {
          return { state: 'unmet', detail: `The network rule (${label}) is not installed. ${REPAIR}` };
        }
        // Tailscale's own resolver answers on every tailnet machine; the
        // router stands in for the LAN.
        const gateway = /gateway:\s*(\S+)/.exec((await host.run('route', ['-n', 'get', 'default'])).output)?.[1];
        const reached = [
          (await reaches('100.100.100.100', '53')) ? 'the tailnet (100.100.100.100)' : null,
          gateway && /^(10|172|192\.168)\./.test(gateway) && (await reaches(gateway, '53')) ? `the LAN (${gateway})` : null
        ].filter(Boolean);
        return reached.length
          ? { state: 'unmet', detail: `This account reached ${reached.join(' and ')}. ${REPAIR}` }
          : { state: 'met', detail: `Blocked by ${label}.` };
      }
    },
    {
      id: 'ai-chrome-ports',
      title: 'No other account’s Chrome has a debugging port',
      feature: 'keeps agents out of your own browser',
      required: false,
      async check() {
        const self = Number((await host.run('id', ['-u'])).output.trim());
        const ports = foreignDebugPorts((await host.run('ps', ['-axo', 'uid=,pid=,command='])).output, self);
        return ports.length
          ? {
              state: 'unmet',
              detail: `A browser of uid ${ports.map((p) => `${p.uid} (pid ${p.pid}) listens on 127.0.0.1:${p.port}`).join(', ')}: this account can drive it. Quit it and start it without --remote-debugging-port.`
            }
          : { state: 'met', detail: 'None.' };
      }
    }
  ];
}
