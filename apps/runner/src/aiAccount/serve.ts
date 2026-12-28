import { type ChildProcess, execFileSync, spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { aiIdentity } from '@shared/all/helpers/board-agent-core/ops-identity';

import { configExists, readRunnerConfig } from '../config';
import { AI_KEYCHAIN } from '../keychain';
import { challengePeerCheck } from '../ops/peer';
import { CONFIG_DIR } from '../paths';
import { cliRunner, type CommandRunner, startDesktopSocket } from './desktopSocket';
import { aiRunPaths, readAiAccountSettings } from './settings';

// `factiii-runner ai-account serve`: what the AI account's LaunchDaemon runs
// (.specs/ai-account.md, plan stage 1). It serves `desktop.sock` for Factiii
// Desktop and keeps `factiii-runner start` running once the runner is
// paired (Desktop pairs it over the socket, so the runner may not exist yet
// when this starts). launchd keeps this process up; this keeps the runner up.

const RESTART_MS = 10_000;
/** In the AI runner dir while the person has the runner stopped (`service
 *  stop` over desktop.sock): a restart of this daemon keeps it stopped. */
export const RUNNER_STOPPED_FILE = 'runner-stopped';
const WAIT_FOR_PAIRING_MS = 5_000;

/** The account's own keychain, made and unlocked here. Nobody logs in to
 *  the AI account, so it has no login keychain, and `security` (the runner's
 *  at-rest key, Claude Code's sign-in) hangs without a default one (stage 0
 *  spike). Its password sits in the runner dir, 0600: the same "bound to this
 *  OS user" the login keychain gives. Commands go to `security -i` on stdin,
 *  so the password is in no process's argv. */
export function ensureAiKeychain(home: string, configDir: string): void {
  const keychain = path.join(home, 'Library', 'Keychains', AI_KEYCHAIN);
  const pwFile = path.join(configDir, 'keychain-password');
  if (!fs.existsSync(pwFile)) fs.writeFileSync(pwFile, randomBytes(24).toString('hex'), { mode: 0o600 });
  const pw = fs.readFileSync(pwFile, 'utf-8').trim();
  fs.mkdirSync(path.dirname(keychain), { recursive: true, mode: 0o700 });
  // `default-keychain -d user` and `list-keychains -d user` are kept in
  // ~/Library/Preferences, which a never-logged-in account lacks: without it
  // they never stick (keychain.ts names the keychain itself for that reason).
  fs.mkdirSync(path.join(home, 'Library', 'Preferences'), { recursive: true, mode: 0o700 });
  const lines = [
    ...(fs.existsSync(keychain) ? [] : [`create-keychain -p ${pw} ${keychain}`]),
    `unlock-keychain -p ${pw} ${keychain}`,
    // No timeout, no lock on sleep: an unattended account.
    `set-keychain-settings ${keychain}`,
    `default-keychain -d user -s ${keychain}`,
    `list-keychains -d user -s ${keychain}`
  ];
  execFileSync('/usr/bin/security', ['-i'], { input: `${lines.join('\n')}\n`, stdio: ['pipe', 'ignore', 'pipe'], timeout: 30_000 });
}

export async function runAiAccountServe(): Promise<void> {
  const id = aiIdentity();
  const me = os.userInfo().username;
  if (!id || me !== id.user) throw new Error(`ai-account serve runs as the AI account${id ? ` ${id.user}` : ''}, not ${me}.`);
  const settings = readAiAccountSettings(CONFIG_DIR, process.platform, id);
  if (!settings.enabled || !settings.ownerUid) {
    throw new Error(`${path.join(CONFIG_DIR, 'ai-account.json')} must say enabled with the person's ownerUid (the setup script writes it).`);
  }
  const paths = aiRunPaths(id);
  const log = (line: string) => console.log(`[ai-account] ${line}`);
  ensureAiKeychain(os.homedir(), CONFIG_DIR);

  // A fresh token each start, group-readable through the run dir's group
  // (the ops group, the person's): a copy from before a restart opens nothing.
  const token = randomBytes(32).toString('hex');
  fs.writeFileSync(`${paths.token}.tmp`, `${token}\n`, { mode: 0o640 });
  fs.renameSync(`${paths.token}.tmp`, paths.token);
  // The LaunchDaemon's umask (077) took the group's read off the mode above.
  fs.chmodSync(paths.token, 0o640);

  const logFile = path.join(CONFIG_DIR, 'logs', 'runner.log');
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  const entry = [process.execPath, ...process.execArgv, path.resolve(process.argv[1] ?? 'factiii-runner')];
  let child: ChildProcess | null = null;
  const stoppedFile = path.join(CONFIG_DIR, RUNNER_STOPPED_FILE);

  const startRunner = () => {
    if (child || fs.existsSync(stoppedFile)) return;
    if (!configExists()) {
      setTimeout(startRunner, WAIT_FOR_PAIRING_MS);
      return;
    }
    const out = fs.openSync(logFile, 'a');
    log('starting the runner');
    child = spawn(entry[0]!, [...entry.slice(1), 'start'], { env: process.env, stdio: ['ignore', out, out] });
    fs.closeSync(out);
    child.on('exit', (code, signal) => {
      child = null;
      if (fs.existsSync(stoppedFile)) {
        log('runner stopped (service stop)');
        return;
      }
      log(`runner exited (${signal ?? code}); again in ${RESTART_MS / 1000}s`);
      setTimeout(startRunner, RESTART_MS);
    });
  };

  const cli = cliRunner(entry, process.env);
  const run: CommandRunner = async (args, out, signal) => {
    // The service is this process: launchd's job is ours, not the CLI's
    // per-user LaunchAgent, which the AI account never has.
    if (args[0] === 'service' && args[1] === 'stop') {
      fs.writeFileSync(stoppedFile, `${new Date().toISOString()}\n`);
      // The supervisor waits on its worker with spawnSync, so a SIGTERM to
      // it alone leaves the worker running (seen on Factiii Dev): the worker
      // first (-P: the supervisor's children), then the supervisor.
      if (child?.pid) spawnSync('pkill', ['-TERM', '-P', String(child.pid)]);
      child?.kill('SIGTERM');
      out('The AI account\'s runner is stopped.\n');
      return 0;
    }
    if (args[0] === 'service' && args[1] === 'hand-back') {
      // Rollback (`ai-account off`): this copy refreshed the pairing's
      // tokens, so the person's copy takes them back; its own refresh token
      // is spent, and the server ends a pairing when a spent one comes back.
      // Only once stopped, so this copy never refreshes again.
      for (let i = 0; child && i < 40; i += 1) await new Promise((r) => setTimeout(r, 200));
      const config = child || !fs.existsSync(stoppedFile) ? null : readRunnerConfig();
      if (!config) {
        out('The AI account\'s runner is not stopped.\n');
        return 1;
      }
      out(`${JSON.stringify({ token: config.authToken, refreshToken: config.refreshToken ?? null })}\n`);
      return 0;
    }
    if (args[0] === 'service' && args[1] === 'start') {
      fs.rmSync(stoppedFile, { force: true });
      startRunner();
      out('The AI account\'s runner is starting.\n');
      return 0;
    }
    if (args[0] === 'service') {
      const status = { name: id.label, installed: 'yes', loaded: true, running: !!child, pid: child?.pid ?? null, log: logFile };
      out(args.includes('--json') ? `${JSON.stringify(status)}\n` : `Service:   ${status.name}\nRunning:   ${status.running ? 'yes' : 'no'}\nLog:       ${logFile}\n`);
      return 0;
    }
    const code = await cli(args, out, signal);
    if (args[0] === 'connect' && code === 0) startRunner();
    return code;
  };

  await startDesktopSocket({
    socketPath: paths.socket,
    peer: challengePeerCheck({ peerDir: paths.peerDir, allowedUids: new Set([settings.ownerUid]) }),
    token,
    run,
    log
  });
  log(`desktop.sock up at ${paths.socket} for uid ${settings.ownerUid}`);
  startRunner();
  await new Promise<never>(() => undefined);
}
