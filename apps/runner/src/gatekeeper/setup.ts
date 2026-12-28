import {
  type AiIdentity,
  gateRunDirOf,
  PROD_AI,
  shareGroupOf,
  sharedFolderOf
} from '@shared/all/helpers/board-agent-core/ops-identity';

import { renderLaunchDaemon } from '../ops/servers';

// The gatekeeper's part of the AI account's admin script (.specs/ai-account.md
// "Gatekeeper", plan stage 4): the share group (you and the AI account), the
// shared folder (you write, it reads), the gatekeeper's run dir, and its
// LaunchAgent in your account (Calendar permission is per GUI session).

export const gatekeeperLabelOf = (id: AiIdentity): string => id.label.replace(/\.runner$/, '.gatekeeper');

export function gatekeeperPlist(opts: { program: string[]; env?: Record<string, string>; identity?: AiIdentity; owner: string }): string {
  const id = opts.identity ?? PROD_AI;
  const home = `/Users/${opts.owner}`;
  const runnerDir = `${home}/${id === PROD_AI ? '.factiii-runner' : '.factiii-runner-dev'}`;
  return renderLaunchDaemon({
    label: gatekeeperLabelOf(id),
    user: opts.owner,
    group: 'staff',
    program: [...opts.program, 'gatekeeper', 'serve'],
    run: { kind: 'keep-alive' },
    opsHome: home,
    log: `${runnerDir}/logs/gatekeeper.log`,
    workingDir: home,
    env: { USER: opts.owner, ...(id === PROD_AI ? {} : { FACTIII_RUNNER_DIR: runnerDir }), ...(opts.env ?? {}) }
  });
}

/** Runs as root inside the setup script, after the account and `free_id`. */
export function gatekeeperScript(opts: {
  owner: string;
  ownerUid: number;
  program: string[];
  env?: Record<string, string>;
  identity?: AiIdentity;
}): string {
  const id = opts.identity ?? PROD_AI;
  const group = shareGroupOf(id);
  const folder = sharedFolderOf(id);
  const run = gateRunDirOf(id);
  const label = gatekeeperLabelOf(id);
  const agent = `/Users/${opts.owner}/Library/LaunchAgents/${label}.plist`;
  return `# The shared folder and the gatekeeper. Group ${group}: ${opts.owner} and ${id.user} only.
# "${folder}": ${opts.owner}'s, 2750, so ${id.user} reads it and nobody else does.
# ${run} (gatekeeper.sock): ${opts.owner}'s, so only the gatekeeper serves it.
if ! dscl . -read /Groups/${group} >/dev/null 2>&1; then
  GID=$(free_id)
  dscl . -create /Groups/${group}
  dscl . -create /Groups/${group} PrimaryGroupID "$GID"
  dscl . -create /Groups/${group} RealName "${id.realName.replace(/ AI$/, '')} shared folder"
fi
dseditgroup -o edit -a ${id.user} -t user ${group}
dseditgroup -o edit -a ${opts.owner} -t user ${group}
dscacheutil -flushcache || true
for d in "${folder}" ${run}; do [ ! -L "$d" ] || { echo "Refusing a link at $d" >&2; exit 1; }; done
install -d -o ${opts.owner} -g ${group} -m 2750 "${folder}"
chown ${opts.owner}:${group} "${folder}"
chmod 2750 "${folder}"
install -d -o ${opts.owner} -g ${group} -m 0750 ${run}
install -d -o ${opts.owner} -g ${group} -m 1730 ${run}/peer
chown ${opts.owner}:${group} ${run} ${run}/peer
chmod 0750 ${run}
chmod 1730 ${run}/peer
install -d -o ${opts.owner} -g staff -m 0755 /Users/${opts.owner}/Library/LaunchAgents
cat > ${agent} <<'PLIST'
${gatekeeperPlist({ ...opts, identity: id })}PLIST
chown ${opts.owner}:staff ${agent}
chmod 0644 ${agent}
launchctl bootout gui/${opts.ownerUid}/${label} 2>/dev/null || true
launchctl bootstrap gui/${opts.ownerUid} ${agent} 2>/dev/null || echo "The gatekeeper starts at ${opts.owner}'s next login."
`;
}
