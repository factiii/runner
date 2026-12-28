import {
  aiHomeOf,
  type AiIdentity,
  aiRunDirOf,
  aiRunnerDirOf,
  opsHomeOf,
  opsRunDirOf,
  PROD_AI,
  storeLabelOf
} from '@shared/all/helpers/board-agent-core/ops-identity';

import { renderLaunchDaemon } from '../ops/servers';
import { gatekeeperScript } from '../gatekeeper/setup';
import { aiPfScript } from './network';
import { aiAccountSettingsShell } from './settings';

// The AI account's part of the one admin prompt (.specs/ai-account.md, plan
// stage 1). Printed by `factiii-runner ai-account setup-script`, run with
// admin rights by the person (Factiii Desktop's prompt), never by the runner
// or an agent. Idempotent, so the same script repairs.
//
// The account: a standard user, hidden, no password (nobody logs in to it),
// its own primary group, never in `staff` (the person's home is 0750 group
// staff), home 0700. It joins the ops group, which reaches the ops and store
// sockets, and owns a run dir in that group for `desktop.sock`.

const NAME = /^[a-z_][a-z0-9_-]{0,30}$/;
const SAFE = /^[A-Za-z0-9_.\-/ ]+$/;

export function checked(name: string, value: string): string {
  if (!SAFE.test(value)) throw new Error(`${name} has characters the script will not quote: ${value}`);
  return value;
}

/** The runner dir the store service reads (storeServicePlist's). */
export function storeRunnerDirOf(id: AiIdentity, opsOn: boolean, owner: string): string {
  return `${opsOn ? opsHomeOf(id.ops, 'darwin') : `/Users/${owner}`}/${id.runnerDirName}`;
}

/** Vault search (the embedder) belongs where the store service runs: it
 *  reads `<its runner dir>/parts/vault/embedder` (vault/embedderInstall.ts),
 *  never the AI account's. Without it uploads stay ingestStatus PENDING.
 *  A Core ML build (~2.6 GB while it builds), so setup and the move name the
 *  command rather than run it. */
export function vaultSearchCommand(id: AiIdentity, opsOn: boolean, owner: string): string {
  const env = id === PROD_AI ? '' : `FACTIII_RUNNER_DIR=${storeRunnerDirOf(id, opsOn, owner)} `;
  return `${opsOn ? `sudo -u ${id.ops.user} -H ` : ''}${env}factiii-runner parts add vault-search`;
}

function vaultSearchHint(id: AiIdentity, opsOn: boolean, owner: string): string {
  const dir = checked('store dir', storeRunnerDirOf(id, opsOn, owner));
  return `[ -f '${dir}/parts/vault/embedder/installed.json' ] || echo "Vault search is not installed where the stores are, so uploads stay unread. Install it: ${vaultSearchCommand(id, opsOn, owner)}"`;
}

/** The LaunchDaemon that runs `ai-account serve` as the AI account. */
export function aiRunnerPlist(opts: {
  program: string[];
  env?: Record<string, string>;
  identity?: AiIdentity;
}): string {
  const id = opts.identity ?? PROD_AI;
  const home = aiHomeOf(id);
  const plist = renderLaunchDaemon({
    label: id.label,
    user: id.user,
    group: id.user,
    program: [...opts.program, 'ai-account', 'serve'],
    run: { kind: 'keep-alive' },
    opsHome: home,
    log: `{home}/${id.runnerDirName}/logs/ai-account.log`,
    workingDir: home,
    env: {
      USER: id.user,
      LOGNAME: id.user,
      // The default dir for the real account; Dev's own name, so Dev's
      // runner, keys and tmux socket stay apart in its account too.
      ...(id === PROD_AI ? {} : { FACTIII_RUNNER_DIR: aiRunnerDirOf(id) }),
      ...(opts.env ?? {})
    }
  });
  // Its own security session, as the stage 0 spike ran it (the keychain,
  // simulators and Colima were checked that way).
  return plist.replace('  <key>Umask</key>', '  <key>SessionCreate</key><true/>\n  <key>Umask</key>');
}

/** The store service's LaunchDaemon (.specs/ai-account.md "Store service"):
 *  as the ops user with ops on, else as the person, who then also hosts the
 *  ops half (`--with-ops`, plan stage 2c). */
export function storeServicePlist(opts: {
  program: string[];
  env?: Record<string, string>;
  identity?: AiIdentity;
  owner: string;
  ownerUid: number;
  opsOn: boolean;
}): string {
  const id = opts.identity ?? PROD_AI;
  const home = opts.opsOn ? opsHomeOf(id.ops, 'darwin') : `/Users/${opts.owner}`;
  // The person's runner dir: the default one, or Factiii Dev's.
  const runnerDir = id === PROD_AI ? null : `${home}/.factiii-runner-dev`;
  return renderLaunchDaemon({
    label: storeLabelOf(id, opts.opsOn),
    user: opts.opsOn ? id.ops.user : opts.owner,
    group: opts.opsOn ? id.ops.user : 'staff',
    program: [...opts.program, 'store', 'serve', ...(opts.opsOn ? ['--owner-uid', String(opts.ownerUid)] : ['--with-ops'])],
    run: { kind: 'keep-alive' },
    opsHome: home,
    log: `${runnerDir ?? `${home}/.factiii-runner`}/logs/store.log`,
    workingDir: home,
    env: {
      USER: opts.opsOn ? id.ops.user : opts.owner,
      ...(runnerDir ? { FACTIII_RUNNER_DIR: runnerDir } : {}),
      ...(opts.env ?? {})
    }
  });
}

export function aiAccountSetupScript(opts: {
  /** The person, who joins the ops group to reach desktop.sock. */
  owner: string;
  ownerUid: number;
  /** argv of the runner as the daemon runs it (`ai-account serve` is added). */
  program: string[];
  env?: Record<string, string>;
  identity?: AiIdentity;
  /** Ops is on: the store service runs as the ops user in its run dir.
   *  Off: the run dir becomes the person's, and so does the service. */
  opsOn?: boolean;
}): string {
  const id = opts.identity ?? PROD_AI;
  const opsOn = opts.opsOn ?? false;
  if (!NAME.test(opts.owner) || opts.owner === id.user || opts.owner === id.ops.user) {
    throw new Error(`Not a user this script may name: ${opts.owner}`);
  }
  if (!Number.isInteger(opts.ownerUid) || opts.ownerUid < 500) throw new Error(`Not a person's uid: ${opts.ownerUid}`);
  const u = id.user;
  const group = id.ops.group;
  const home = checked('home', aiHomeOf(id));
  const runnerDir = checked('runner dir', aiRunnerDirOf(id));
  const run = checked('run dir', aiRunDirOf(id));
  const plist = aiRunnerPlist({ program: opts.program, env: opts.env, identity: id });
  const storeRun = checked('store run dir', opsRunDirOf(id.ops, 'darwin'));
  const storeHost = opsOn ? id.ops.user : opts.owner;
  const storeLabel = storeLabelOf(id, opsOn);
  const otherStoreLabel = storeLabelOf(id, !opsOn);
  const storePlist = storeServicePlist({ ...opts, identity: id, opsOn });
  return `#!/bin/sh
# Factiii AI account: setup and repair (.specs/ai-account.md). Run once with
# admin rights:  sudo sh ai-account-setup.sh
set -eu
[ "$(id -u)" = 0 ] || { echo "Run with sudo." >&2; exit 1; }

free_id() {
  for id in $(seq ${id.firstId} ${id.lastId}); do
    dscl . -list /Users UniqueID | awk '{print $2}' | grep -qx "$id" && continue
    dscl . -list /Groups PrimaryGroupID | awk '{print $2}' | grep -qx "$id" && continue
    echo "$id"; return
  done
  echo "No free id in ${id.firstId}-${id.lastId}" >&2; exit 1
}

# The account and its own group: hidden, no password, a shell for its
# terminals. Not staff: the person's home is 0750 group staff.
if ! dscl . -read /Users/${u} >/dev/null 2>&1; then
  ID=$(free_id)
  dscl . -create /Groups/${u}
  dscl . -create /Groups/${u} PrimaryGroupID "$ID"
  dscl . -create /Groups/${u} RealName "${id.realName}"
  dscl . -create /Users/${u}
  dscl . -create /Users/${u} UniqueID "$ID"
  dscl . -create /Users/${u} PrimaryGroupID "$ID"
  dscl . -create /Users/${u} RealName "${id.realName}"
  dscl . -create /Users/${u} UserShell /bin/zsh
  dscl . -create /Users/${u} NFSHomeDirectory ${home}
  dscl . -create /Users/${u} Password '*'
  dscl . -create /Users/${u} IsHidden 1
fi
dseditgroup -o edit -d ${u} -t user staff 2>/dev/null || true

# The ops group: the ops and store sockets, and desktop.sock's run dir. The
# person joins it too.
if ! dscl . -read /Groups/${group} >/dev/null 2>&1; then
  GID=$(free_id)
  dscl . -create /Groups/${group}
  dscl . -create /Groups/${group} PrimaryGroupID "$GID"
  dscl . -create /Groups/${group} RealName "${id.ops.groupRealName}"
fi
dseditgroup -o edit -a ${u} -t user ${group}
dseditgroup -o edit -a ${opts.owner} -t user ${group}
# Simulators and Xcode debugging without an admin prompt.
dseditgroup -o edit -a ${u} -t user _developer
dscacheutil -flushcache || true
if id -Gn ${u} | tr ' ' '\\n' | grep -qx staff; then echo "${u} is still in staff." >&2; exit 1; fi

# Home 0700, the runner dir and its setting (the person's uid: the one peer
# desktop.sock takes). A planted link is refused: chown as root follows it.
[ ! -L ${home} ] && [ ! -L ${runnerDir} ] || { echo "Refusing a link in ${home}" >&2; exit 1; }
install -d -o ${u} -g ${u} -m 0700 ${home} ${runnerDir} ${runnerDir}/logs
chown ${u}:${u} ${home}
chmod 0700 ${home}
${aiAccountSettingsShell(runnerDir, { enabled: true, ownerUid: opts.ownerUid }, `${u}:${u}`)}

# desktop.sock's run dir: the person (ops group) may enter, nobody else.
install -d -o ${u} -g ${group} -m 0750 ${run}
install -d -o ${u} -g ${group} -m 1730 ${run}/peer
chown ${u}:${group} ${run} ${run}/peer
chmod 0750 ${run}
chmod 1730 ${run}/peer

# The runner, as the AI account.
cat > /Library/LaunchDaemons/${id.label}.plist <<'PLIST'
${plist}PLIST
chown root:wheel /Library/LaunchDaemons/${id.label}.plist
chmod 0644 /Library/LaunchDaemons/${id.label}.plist
launchctl bootout system/${id.label} 2>/dev/null || true
i=0
while launchctl print system/${id.label} >/dev/null 2>&1 && [ $i -lt 20 ]; do sleep 0.5; i=$((i+1)); done
i=0
until launchctl bootstrap system /Library/LaunchDaemons/${id.label}.plist; do
  i=$((i+1))
  [ $i -ge 5 ] && { echo "Could not start the AI account's runner (launchctl bootstrap)." >&2; exit 1; }
  sleep 1
done

# The store service (both runner stores) in the protected account, behind
# store.sock in the ops run dir: ${storeHost}'s, group ${group}, so the AI
# account and the person reach the socket and nothing else of it.
[ ! -L ${storeRun} ] || { echo "Refusing a link at ${storeRun}" >&2; exit 1; }
install -d -o ${storeHost} -g ${group} -m 0750 ${storeRun} ${storeRun}/boards
install -d -o ${storeHost} -g ${group} -m 1730 ${storeRun}/peer
chown ${storeHost}:${group} ${storeRun} ${storeRun}/boards ${storeRun}/peer
chmod 0750 ${storeRun} ${storeRun}/boards
chmod 1730 ${storeRun}/peer
# One store service: the other account's, from before ops was turned on or
# off, would hold the same socket.
${opsOn ? `# Its runner dir in the ops home: launchd opens its log there.
install -d -o ${storeHost} -g ${storeHost} -m 0700 ${checked('store dir', storeRunnerDirOf(id, true, opts.owner))} ${storeRunnerDirOf(id, true, opts.owner)}/logs
` : ''}launchctl bootout system/${otherStoreLabel} 2>/dev/null || true
rm -f /Library/LaunchDaemons/${otherStoreLabel}.plist
cat > /Library/LaunchDaemons/${storeLabel}.plist <<'PLIST'
${storePlist}PLIST
chown root:wheel /Library/LaunchDaemons/${storeLabel}.plist
chmod 0644 /Library/LaunchDaemons/${storeLabel}.plist
launchctl bootout system/${storeLabel} 2>/dev/null || true
sleep 1
launchctl bootstrap system /Library/LaunchDaemons/${storeLabel}.plist || { echo "Could not start the store service." >&2; exit 1; }
${opsOn ? `# The ops service lets ${u} call jobs from its next start (ops/serve.ts aiUid).
launchctl kickstart -k system/${id.ops.label} 2>/dev/null || true
` : ''}
${vaultSearchHint(id, opsOn, opts.owner)}

${aiPfScript(id)}
${gatekeeperScript({ ...opts, identity: id })}
echo "Done. ${u} is set up; log out and back in so ${opts.owner} is in group ${group}."
`;
}
