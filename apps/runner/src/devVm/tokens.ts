import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

import { shQuote, VM_TOKEN_DIR } from './ssh';

// Logins in memory only (.specs/dev-vm.md). The sign-ins stay on the Mac, in
// the runner's own homes; the VM is handed what a session needs, on tmpfs:
//   gh      GH_TOKEN: the board's GitHub token.
//   Claude  CLAUDE_CODE_OAUTH_TOKEN: a long-lived `claude setup-token` token
//           the owner stores once (settings.ts). Nothing is refreshed or
//           written back.
//   Codex   its auth.json, on the tmpfs Codex home. Codex refreshes it in
//           place, so it is copied back to the Mac when it changes.
//   Grok    the same, with its own auth.json on the tmpfs Grok home.
// Pushed on every VM start and every session start (devVm.ts).

/** Runs a remote command line in the VM as `user`, with `input` on stdin. */
export type VmExec = (
  user: 'admin' | 'session',
  command: string,
  input?: string
) => Promise<{ code: number; stdout: string; stderr: string }>;

export type SpaceTokens = {
  GH_TOKEN?: string;
  CLAUDE_CODE_OAUTH_TOKEN?: string;
};

/** One `NAME='value'` line per token, for VM_ENV_BIN to source. A value that
 *  cannot be a token (a newline, a NUL) is left out rather than written. */
export function tokenEnvFile(tokens: SpaceTokens): string {
  const lines: string[] = [];
  for (const [name, value] of Object.entries(tokens)) {
    if (typeof value !== 'string') continue;
    const clean = value.trim();
    if (!clean || /[\0\r\n]/.test(clean)) continue;
    lines.push(`${name}=${shQuote(clean)}`);
  }
  return lines.length ? `${lines.join('\n')}\n` : '';
}

export function tokenFilePath(slug: string): string {
  return `${VM_TOKEN_DIR}/${slug}.env`;
}

/** Write a space's token file in the VM: through stdin, never argv, and
 *  renamed into place so a session never sources half of one. */
export async function pushSpaceTokens(
  exec: VmExec,
  slug: string,
  tokens: SpaceTokens
): Promise<void> {
  const file = tokenFilePath(slug);
  const tmp = `${file}.tmp`;
  const res = await exec(
    'session',
    `umask 077 && cat > ${shQuote(tmp)} && mv -f ${shQuote(tmp)} ${shQuote(file)}`,
    tokenEnvFile(tokens)
  );
  if (res.code !== 0) {
    throw new Error(`Could not push tokens into the dev VM: ${res.stderr.trim()}`);
  }
}

const hash = (text: string) => createHash('sha256').update(text).digest('hex');

/** How to read one CLI's auth.json: whether it is worth keeping (anything
 *  else, a half-written file or a signed-out CLI, is never copied back over
 *  the Mac's sign-in), and when it was last refreshed. */
export type AuthFormat = {
  name: string;
  usable: (auth: Record<string, unknown>) => boolean;
  refreshedAt: (auth: Record<string, unknown>) => unknown;
};

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;

/** Codex: `{ tokens: {...}, last_refresh: "<ISO time>" }`. */
export const CODEX_AUTH: AuthFormat = {
  name: 'Codex',
  usable: (auth) => isObject(auth.tokens),
  refreshedAt: (auth) => auth.last_refresh
};

/** Grok: `{ "<provider>::session": { refresh_token, expires_at: "<ISO time>", ... } }`
 *  (grok 2.0.13). A refresh moves expires_at later. */
const grokSession = (auth: Record<string, unknown>) =>
  Object.values(auth).find((v): v is Record<string, unknown> => isObject(v) && typeof v.refresh_token === 'string');
export const GROK_AUTH: AuthFormat = {
  name: 'Grok',
  usable: (auth) => grokSession(auth) !== undefined,
  refreshedAt: (auth) => grokSession(auth)?.expires_at
};

function parseAuth(text: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(text);
    return isObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function usableAuth(format: AuthFormat, text: string): boolean {
  const auth = parseAuth(text);
  return auth !== null && format.usable(auth);
}

function lastRefresh(format: AuthFormat, text: string): number {
  const auth = parseAuth(text);
  const value = auth && format.refreshedAt(auth);
  return typeof value === 'string' ? Date.parse(value) || 0 : 0;
}

/** What the last sync left on both sides, so a change can be told apart
 *  from the copy the runner put there itself. */
export type AuthSyncState = { lastHash: string | null };

export type AuthSyncResult = 'pushed' | 'pulled' | 'same' | 'none';

/**
 * Keep the Mac's and the VM's auth.json of one CLI (Codex, Grok) the same.
 * Whichever side changed since the last sync wins; when both did, the one
 * the CLI refreshed later (`format.refreshedAt`). The Mac's copy is written
 * 0600 and renamed into place.
 */
export async function syncAuth(opts: {
  exec: VmExec;
  format: AuthFormat;
  hostPath: string;
  vmPath: string;
  state: AuthSyncState;
}): Promise<AuthSyncResult> {
  const { exec, format, hostPath, vmPath, state } = opts;
  const host = await fs.readFile(hostPath, 'utf-8').catch(() => null);
  const read = await exec('session', `cat ${shQuote(vmPath)} 2>/dev/null`);
  const vm = read.code === 0 && read.stdout ? read.stdout : null;
  if (host === null && vm === null) return 'none';
  const hostHash = host === null ? null : hash(host);
  const vmHash = vm === null ? null : hash(vm);
  if (hostHash === vmHash) {
    state.lastHash = hostHash;
    return 'same';
  }
  const vmChanged = vm !== null && vmHash !== state.lastHash;
  const hostChanged = host !== null && hostHash !== state.lastHash;
  const pull =
    vmChanged &&
    usableAuth(format, vm) &&
    (!hostChanged || host === null || lastRefresh(format, vm) > lastRefresh(format, host));
  if (pull) {
    await fs.mkdir(path.dirname(hostPath), { recursive: true });
    const tmp = `${hostPath}.devvm.tmp`;
    await fs.writeFile(tmp, vm, { encoding: 'utf-8', mode: 0o600 });
    await fs.rename(tmp, hostPath);
    state.lastHash = vmHash;
    return 'pulled';
  }
  if (host === null) return 'none';
  const tmp = `${vmPath}.tmp`;
  const res = await exec(
    'session',
    `umask 077 && mkdir -p "$(dirname ${shQuote(vmPath)})" && cat > ${shQuote(tmp)} && mv -f ${shQuote(tmp)} ${shQuote(vmPath)}`,
    host
  );
  if (res.code !== 0) {
    throw new Error(`Could not push the ${format.name} sign-in into the dev VM: ${res.stderr.trim()}`);
  }
  state.lastHash = hostHash;
  return 'pushed';
}
