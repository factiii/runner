import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { type AiIdentity, aiRunnerDirOf } from '@shared/all/helpers/board-agent-core/ops-identity';

import { aiAccountSettingsShell } from './settings';
import { checked } from './setup';

// "Move this runner to the AI account" (.specs/ai-account.md "Migration",
// plan stage 5). The plan is read from the person's runner dir; the script it
// becomes runs behind the person's admin prompt. Every step is a copy, never
// a move: the person's folder stays as it was, so rollback is the setting
// off. "Remove old copies" is its own script, later.

/** Never copied to the AI account: each side's own setting, the person's
 *  gatekeeper audit, the ops half and the secrets, the runner's own updates,
 *  logs and helpers (rebuilt there). */
const STAYS = ['ai-account.json', 'gatekeeper', 'ops', 'ops-stage', 'ops-migration-backup', 'secrets', 'updates', 'logs', 'bin', 'ai-migrate.key'];

/** The stores (.specs/ai-account.md "Store service"): they belong to the
 *  protected account. Ops off, that is the person's, so they stay put. The
 *  store channel's private and ticket keys too: the AI account holding them
 *  could open and forge sealed store calls. */
export const PROTECTED = [
  'parts/vault',
  'parts/runner-storage',
  'parts/store-backups',
  'runner-cloud.key',
  'store-channel.json',
  'store-grants.json',
  'store-service.json'
];

/** The at-rest key's hand-off file in the person's runner dir (0600, like
 *  runner-cloud.key beside it); the script moves it into the AI account's
 *  keychain and deletes it. */
export const KEY_HANDOFF = 'ai-migrate.key';

const SKIP_WALK = new Set(['node_modules', '.git', '.next', '.turbo', 'Pods', 'DerivedData']);
const REPO_DEPTH = 3;

export type MigrationPlan = {
  from: string;
  to: string;
  /** Where the stores go: the ops user's runner dir, or null (ops off: they
   *  stay in `from`, where the store service already reads them). */
  protectedTo: string | null;
  /** Paths relative to `from`, each copied whole. */
  copy: string[];
  /** Relative paths copied to `protectedTo` when it is set. */
  protectedCopy: string[];
  /** Each repo in `to` and its worktrees, for `git worktree repair`. */
  worktrees: { repo: string; worktrees: string[] }[];
  /** Worktrees outside `from`: not copied, the AI account cannot reach them. */
  outside: string[];
  /** Claude project folders (keyed by path) in `to`'s Claude home. */
  claudeRenames: { from: string; to: string }[];
  signIns: string[];
  vaultSearch: { installed: boolean; command: string };
};

export const SESSIONS_RUNNING = (names: string[]) =>
  `Sessions are running on this runner (${names.join(', ')}). Close them, then move it to the AI account.`;

/** Claude Code keys a project folder by its path, every other character a dash. */
export const claudeProjectName = (dir: string) => dir.replace(/[^a-zA-Z0-9]/g, '-');

const rel = (from: string, p: string) => path.relative(from, p);
const inside = (dir: string, p: string) => p === dir || p.startsWith(`${dir}/`);

/** `from`'s entries to copy: whole, unless something below stays. */
function copyList(from: string, skip: string[], dir = from): string[] {
  const out: string[] = [];
  for (const name of fs.readdirSync(dir).sort()) {
    const r = rel(from, path.join(dir, name));
    if (skip.includes(r)) continue;
    const below = skip.some((s) => s.startsWith(`${r}/`));
    out.push(...(below ? copyList(from, skip, path.join(dir, name)) : [r]));
  }
  return out;
}

/** Main checkouts (a `.git` folder) within REPO_DEPTH of `from`. */
function findRepos(dir: string, depth = 0): string[] {
  if (depth > REPO_DEPTH) return [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  if (entries.some((e) => e.name === '.git' && e.isDirectory())) return [dir];
  return entries
    .filter((e) => e.isDirectory() && !SKIP_WALK.has(e.name))
    .flatMap((e) => findRepos(path.join(dir, e.name), depth + 1));
}

/** A repo's linked worktrees: `.git/worktrees/<name>/gitdir` holds each one's `.git` file path. */
function linkedWorktrees(repo: string): string[] {
  const admin = path.join(repo, '.git', 'worktrees');
  if (!fs.existsSync(admin)) return [];
  return fs
    .readdirSync(admin)
    .map((name) => {
      try {
        return path.dirname(fs.readFileSync(path.join(admin, name, 'gitdir'), 'utf-8').trim());
      } catch {
        return null;
      }
    })
    .filter((p): p is string => !!p);
}

export function migrationPlan(opts: {
  from: string;
  to: string;
  protectedTo: string | null;
  /** tmux sessions in `from` (the CLI lists them). */
  sessions: string[];
  /** The command that installs vault-search where the stores are. */
  vaultSearchCommand: string;
}): MigrationPlan {
  if (opts.sessions.length) throw new Error(SESSIONS_RUNNING(opts.sessions));
  const { from, to } = opts;
  const toAi = (p: string) => path.join(to, rel(from, p));
  // A board's secrets stay with the person, like the runner's own.
  const boardSecrets = fs
    .readdirSync(from)
    .filter((name) => fs.existsSync(path.join(from, name, 'secrets')))
    .map((name) => `${name}/secrets`);
  const skip = [...STAYS, ...PROTECTED, ...boardSecrets];
  const copy = copyList(from, skip);
  const copied = (p: string) => copy.some((c) => inside(path.join(from, c), p));

  const worktrees: MigrationPlan['worktrees'] = [];
  const outside: string[] = [];
  for (const repo of findRepos(from).filter(copied)) {
    const linked = linkedWorktrees(repo);
    outside.push(...linked.filter((w) => !copied(w)));
    worktrees.push({ repo: toAi(repo), worktrees: linked.filter(copied).map(toAi) });
  }

  // Projects keyed by a path in `from`; not those of a sibling dir whose name
  // only starts the same (`.factiii-runner-dev` beside `.factiii-runner`).
  const projects = path.join(from, 'agent-home', 'claude', 'projects');
  const oldKey = claudeProjectName(from);
  const siblings = fs
    .readdirSync(path.dirname(from))
    .filter((n) => n !== path.basename(from) && n.startsWith(path.basename(from)))
    .map((n) => claudeProjectName(path.join(path.dirname(from), n)));
  const ours = (name: string, key: string) => name === key || name.startsWith(`${key}-`);
  const claudeRenames = (fs.existsSync(projects) ? fs.readdirSync(projects) : [])
    .filter((n) => ours(n, oldKey) && !siblings.some((s) => ours(n, s)))
    .map((n) => ({ from: n, to: claudeProjectName(to) + n.slice(oldKey.length) }));

  const signIns = ['codex', 'grok']
    .filter((cli) => fs.existsSync(path.join(from, 'agent-home', cli, 'auth.json')))
    .map((cli) => `${cli}: auth.json copied (a refresh there leaves this account's copy stale)`);
  signIns.push('claude: sign in again in a board terminal (its sign-in is in this account\'s Keychain)');

  const storeDir = opts.protectedTo ?? from;
  return {
    from,
    to,
    protectedTo: opts.protectedTo,
    copy,
    protectedCopy: opts.protectedTo ? PROTECTED.filter((p) => fs.existsSync(path.join(from, p))) : [],
    worktrees,
    outside,
    claudeRenames,
    signIns,
    vaultSearch: {
      // The store service reads the embedder from its own runner dir
      // (vault/embedderInstall.ts embedderPaths), never the AI account's.
      installed: fs.existsSync(path.join(storeDir, 'parts', 'vault', 'embedder', 'installed.json')),
      command: opts.vaultSearchCommand
    }
  };
}

/** The runner's at-rest key (keychain.ts) for a runner dir's keychain
 *  account, base64, or null. */
export function readAtRestKey(account: string): string | null {
  try {
    return execFileSync('security', ['find-generic-password', '-s', 'factiii-runner', '-a', account, '-w'], {
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore']
    }).trim();
  } catch {
    return null;
  }
}

const q = (name: string, value: string) => `'${checked(name, value)}'`;

/** What the AI runner dir keeps through a move: its own setting, its
 *  keychain's password and its logs (the LaunchDaemon writes there). */
/** Copied for the AI account's runner, and kept: Desktop reads the person's
 *  ops setting too (helpers/ops-updates.ts). */
const BOTH_KEEP = ['ops.json'];

const AI_KEEPS = ['ai-account.json', 'keychain-password', 'logs'];

/** The script's copy helpers, on $FROM and $TO. `aside` moves what the AI
 *  runner dir already holds (an earlier move, a runner paired there) to a
 *  dated folder beside it, so the copy lands in an empty dir; `undo` puts
 *  it back. `cp1` copies one entry with rsync, which skips sockets and
 *  fifos (a board's redis.sock) where ditto stops. */
export function copyHelpers(): string {
  const keep = `${AI_KEEPS.join('|')}) continue;;`;
  return [
    'BK=""',
    'aside() {',
    '  BK=$(mktemp -d "$TO.before-move-$(date +%Y%m%d%H%M%S).XXXX")',
    '  chown "$(stat -f %u:%g "$TO")" "$BK"',
    `  for e in $(ls -A "$TO"); do case $e in ${keep} esac; mv "$TO/$e" "$BK/$e"; done`,
    '}',
    'undo() {',
    '  [ -n "$BK" ] && [ -d "$BK" ] || return 0',
    `  for e in $(ls -A "$TO"); do case $e in ${keep} esac; rm -rf "\${TO:?}/$e"; done`,
    '  for e in $(ls -A "$BK"); do mv "$BK/$e" "$TO/$e"; done',
    '  rmdir "$BK"',
    '}',
    'cp1() { mkdir -p "$TO/$(dirname "$1")"; rsync -rlptgo "$FROM/$1" "$TO/$(dirname "$1")/"; }'
  ].join('\n');
}

/** The admin script that carries out a plan (root: ditto + chown, the
 *  worktree repair as the AI account, the at-rest key into its keychain,
 *  then the LaunchDaemon swap). A rehearsal (`--from`/`--to`) copies and
 *  repairs only: no runner is stopped or started and no setting changes. */
export function migrationScript(plan: MigrationPlan, opts: {
  identity: AiIdentity;
  owner: string;
  ownerUid: number;
  /** The person's runner LaunchAgent (runner-dir.ts launchdLabel). */
  personLabel: string;
  /** keychain.ts's account for `to`, where the AI side reads the key. */
  toAccount: string;
  /** The ops user, who owns `protectedTo`. */
  opsUser: string;
  rehearsal: boolean;
  /** The command that started the person's runner when the app did (no
   *  login service): run again if the move fails. */
  restart?: string | null;
  now?: Date;
}): string {
  const id = opts.identity;
  const u = id.user;
  const aiDir = checked('AI runner dir', aiRunnerDirOf(id));
  const toKey = `${plan.to}/${KEY_HANDOFF}`;
  if (!/^[\w.:-]+$/.test(opts.toAccount)) throw new Error(`Not a keychain account: ${opts.toAccount}`);
  const lines = [
    '#!/bin/sh',
    `# Factiii: move this runner to the AI account ${u} (.specs/ai-account.md "Migration").`,
    '# Copies only: the old folder stays, so turning the setting off rolls back.',
    'set -eu',
    '[ "$(id -u)" = 0 ] || { echo "Run with sudo." >&2; exit 1; }',
    `id -u ${u} >/dev/null 2>&1 || { echo "The AI account ${u} is not set up yet (Create the AI account)." >&2; exit 1; }`,
    `FROM=${q('from', plan.from)}`,
    `TO=${q('to', plan.to)}`,
    '[ ! -L "$TO" ] || { echo "Refusing a link at $TO" >&2; exit 1; }'
  ];
  if (!opts.rehearsal) {
    lines.push(
      '',
      '# Both runners stopped: nothing writes while it copies.',
      `launchctl bootout gui/${opts.ownerUid}/${checked('label', opts.personLabel)} 2>/dev/null || true`,
      `launchctl bootout system/${id.label} 2>/dev/null || true`,
      'sleep 2'
    );
  }
  const personPlist = `/Users/${checked('owner', opts.owner)}/Library/LaunchAgents/${checked('label', opts.personLabel)}.plist`;
  lines.push('', copyHelpers(), `install -d -o ${u} -g ${u} -m 0700 "$TO"`);
  if (!opts.rehearsal) {
    lines.push(
      '# Failed partway: what the AI dir held goes back, and both runners run',
      '# again as before (the setting is written last, so it never changed).',
      'failed() {',
      '  echo "The move failed; putting things back." >&2',
      '  undo',
      `  launchctl bootstrap system /Library/LaunchDaemons/${id.label}.plist 2>/dev/null || true`,
      `  [ ! -f '${personPlist}' ] || launchctl bootstrap gui/${opts.ownerUid} '${personPlist}' || true`,
      ...(opts.restart ? [`  launchctl asuser ${opts.ownerUid} sudo -u ${opts.owner} -H ${opts.restart} >> "$FROM/logs/runner.log" 2>&1 &`] : []),
      '}',
      'trap \'rc=$?; [ $rc = 0 ] || failed; exit $rc\' EXIT',
      'aside'
    );
  }
  lines.push(
    ...plan.copy.map((r) => `cp1 ${q('path', r)}`),
    `chown -R ${u}:${u} "$TO"`
  );
  if (plan.claudeRenames.length) {
    lines.push('', '# Claude project folders are keyed by path.', 'P="$TO/agent-home/claude/projects"');
    for (const r of plan.claudeRenames) {
      lines.push(`[ -e "$P/${checked('project', r.to)}" ] || mv "$P/${checked('project', r.from)}" "$P/${r.to}"`);
    }
  }
  if (plan.worktrees.some((w) => w.worktrees.length)) {
    lines.push('', '# Worktree metadata holds absolute paths: repaired as the AI account.');
    for (const w of plan.worktrees.filter((x) => x.worktrees.length)) {
      const args = w.worktrees.map((p) => q('worktree', p)).join(' ');
      lines.push(`sudo -u ${u} -H git -C ${q('repo', w.repo)} worktree repair ${args} || echo "git worktree repair failed in ${w.repo}" >&2`);
    }
  }
  lines.push(
    '',
    '# The at-rest key (config.json, tokens): into the AI account\'s own keychain',
    '# on stdin, never argv. Same runner token: no re-pair.',
    `if [ -f "$FROM/${KEY_HANDOFF}" ]; then`,
    `  install -o ${u} -g ${u} -m 0600 "$FROM/${KEY_HANDOFF}" ${q('key', toKey)}`,
    `  rm -f "$FROM/${KEY_HANDOFF}"`,
    `  sudo -u ${u} -H /bin/sh -s <<'KEY'`,
    'set -eu',
    'KC="$HOME/Library/Keychains/factiii-ai.keychain-db"',
    `PW=${q('AI runner dir', `${aiDir}/keychain-password`)}`,
    '[ -f "$PW" ] || (umask 077; openssl rand -hex 24 > "$PW")',
    'mkdir -p "$HOME/Library/Keychains"',
    `{ [ -f "$KC" ] || echo "create-keychain -p $(cat "$PW") $KC"; echo "unlock-keychain -p $(cat "$PW") $KC"; echo "add-generic-password -s factiii-runner -a ${opts.toAccount} -w $(cat ${q('key', toKey)}) -U $KC"; } | security -i >/dev/null`,
    `rm -f ${q('key', toKey)}`,
    'KEY',
    'fi'
  );
  if (plan.protectedTo && plan.protectedCopy.length) {
    lines.push('', '# The stores, to the protected account (ops); one it already has is kept.', `PR=${q('protected dir', plan.protectedTo)}`);
    for (const r of plan.protectedCopy) {
      lines.push(`[ -e "$PR/${checked('path', r)}" ] || { mkdir -p "$PR/$(dirname ${q('path', r)})"; rsync -rlptgo "$FROM/${r}" "$PR/$(dirname ${q('path', r)})/"; }`);
    }
    lines.push(`chown -R ${checked('ops user', opts.opsUser)}:${opts.opsUser} "$PR"`);
  }
  if (!opts.rehearsal) {
    lines.push(
      '',
      '# The setting on: this runner starts in the AI account from now on.',
      aiAccountSettingsShell('"$FROM"', { enabled: true, migratedAt: (opts.now ?? new Date()).toISOString() }, checked('owner', opts.owner)),
      `rm -f '${aiDir}/runner-stopped'`,
      `launchctl bootstrap system /Library/LaunchDaemons/${id.label}.plist`
    );
  }
  lines.push('', `echo "Copied ${plan.copy.length} paths to ${plan.to}."`, '');
  return lines.join('\n');
}

/** Removes the person's copies once the AI account's runner has had a good
 *  session and a good store read: what the move copied, never the stores. */
export function removeOldScript(plan: MigrationPlan): string {
  const removed = plan.copy.filter((r) => !BOTH_KEEP.includes(r));
  return [
    '#!/bin/sh',
    '# Factiii: remove the old copies of a runner that moved to the AI account.',
    'set -eu',
    '[ "$(id -u)" = 0 ] || { echo "Run with sudo." >&2; exit 1; }',
    `FROM=${q('from', plan.from)}`,
    ...removed.map((r) => `rm -rf "$FROM"/${q('path', r)}`),
    `echo "Removed ${removed.length} paths from ${plan.from}."`,
    ''
  ].join('\n');
}
