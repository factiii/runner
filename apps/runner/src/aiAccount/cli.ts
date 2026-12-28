import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { execFileSync } from 'node:child_process';

import {
  aiIdentity,
  type AiIdentity,
  aiRunnerDirOf,
  PROD_AI
} from '@shared/all/helpers/board-agent-core/ops-identity';
import {
  keychainAccount,
  launchdLabel,
  SECOND_RUNNER_REFUSAL,
  tmuxSocketName
} from '@shared/all/helpers/board-agent-core/runner-dir';
import { parseRunnerOnline, readRunnerOnline, RUNNER_ONLINE_FILE } from '@shared/all/helpers/runnerOnline';
import type { Command } from 'commander';

import { readRunnerConfig, writeRunnerConfig } from '../config';
import { readDevVmSettings } from '../devVm/settings';
import { appServeProgram } from '../ops/cliDesktop';
import { readOpsSettings } from '../ops/settings';
import { CONFIG_DIR } from '../paths';
import { isUsableRefresh } from '../runnerToken';
import { callDesktopSocket } from './desktopSocket';
import { KEY_HANDOFF, migrationPlan, migrationScript, readAtRestKey, removeOldScript } from './migrate';
import { runAiAccountServe } from './serve';
import { aiAccountSetupScript, checked, storeRunnerDirOf, vaultSearchCommand } from './setup';
import { aiRunPaths, readAiAccountSettings, writeAiAccountSettings } from './settings';

// `factiii-runner ai-account ...` (.specs/ai-account.md): the person's
// controls for the AI account, and the two halves of desktop.sock. Nothing
// here creates a user or uses sudo: the setup script is printed for the
// person's admin prompt.

export function registerAiAccountCommands(program: Command): void {
  const ai = program
    .command('ai-account')
    .description('The AI account: the runner and every AI in their own macOS user (off by default)')
    .hook('preAction', () => {
      if (aiIdentity()) return;
      console.error(SECOND_RUNNER_REFUSAL);
      process.exit(1);
    });

  ai.command('status')
    .description('The setting, the account and whether desktop.sock is there')
    .option('--json', 'print it as JSON (Factiii Desktop reads this)')
    .action((opts: { json?: boolean }) => {
      const id = aiIdentity()!;
      const paths = aiRunPaths(id);
      const settings = readAiAccountSettings(CONFIG_DIR, process.platform, id);
      const report = {
        enabled: settings.enabled,
        migratedAt: settings.migratedAt ?? null,
        user: id.user,
        label: id.label,
        runDir: paths.runDir,
        socket: fs.existsSync(paths.socket)
      };
      if (opts.json) process.stdout.write(`${JSON.stringify(report)}\n`);
      else for (const [k, v] of Object.entries(report)) console.log(`${k}: ${String(v)}`);
    });

  for (const [name, enabled] of [
    ['on', true],
    ['off', false]
  ] as const) {
    ai.command(name)
      .description(`Turn the AI account ${name} for this runner (Factiii Desktop then reaches it over desktop.sock)`)
      .action(async () => {
        if (enabled && readDevVmSettings(CONFIG_DIR).enabled) {
          console.error('The dev VM is on (devvm.json). Turn it off first: factiii-runner devvm off');
          process.exit(1);
        }
        const id = aiIdentity()!;
        const current = readAiAccountSettings(CONFIG_DIR, process.platform, id);
        // Rollback after a move: the AI account's copy of this runner stops
        // first (same runner token: two would end the pairing).
        if (current.migratedAt) {
          const code = await callAi(id, ['service', enabled ? 'start' : 'stop'], () => undefined, QUICK_CALL_MS).catch((err: unknown) => {
            console.error(err instanceof Error ? err.message : String(err));
            return 1;
          });
          if (code !== 0) console.error(`The AI account's runner did not answer (desktop.sock); it may still be ${enabled ? 'stopped' : 'running'}.`);
          else if (!enabled) {
            // Started again even if the hand-back threw (e.g. no login
            // keychain over SSH): a runner left offline is worse.
            await handBack(id).catch((err: unknown) => console.error(err instanceof Error ? err.message : String(err)));
            startOwnService();
          }
        }
        // Rolled back, the move is undone: moving again copies this
        // runner's tokens forward, as they are now (Set up offers it again).
        writeAiAccountSettings(CONFIG_DIR, enabled ? { ...current, enabled } : { enabled });
        console.log(`AI account ${name}.`);
      });
  }

  ai.command('migrate')
    .description('Move this runner to the AI account: the plan, its admin script, or the script that removes the old copies')
    .option('--plan', 'print the plan as JSON')
    .option('--script', 'print the admin script (writes the at-rest key hand-off file first)')
    .option('--remove-old', 'print the script that removes what the move copied')
    .option('--from <dir>', 'rehearsal: copy this runner dir instead (no runner stopped or started)')
    .option('--to <dir>', 'rehearsal: copy into this dir in the AI home instead')
    .action((opts: { plan?: boolean; script?: boolean; removeOld?: boolean; from?: string; to?: string }) => {
      try {
        process.stdout.write(migrateOutput(aiIdentity()!, opts));
      } catch (err) {
        console.error(err instanceof Error ? err.message : String(err));
        process.exit(1);
      }
    });

  ai.command('setup-script')
    .description('Print the admin script that creates the AI account and its runner daemon')
    .option('--app <bundle>', "run the daemon on this app's Electron and the runner it carries")
    .action((opts: { app?: string }) => {
      if (process.platform !== 'darwin') {
        console.error('The AI account is macOS only for now.');
        process.exit(1);
      }
      const id = aiIdentity()!;
      const fromApp = opts.app ? appServeProgram(path.resolve(opts.app), '', '', id.ops) : null;
      const program = fromApp
        ? fromApp.program.slice(0, 2)
        : [process.execPath, path.resolve(process.argv[1] ?? 'factiii-runner')];
      const env = fromApp ? { ELECTRON_RUN_AS_NODE: '1', FACTIII_BUNDLED_RUNNER: '1' } : undefined;
      const me = os.userInfo();
      // The store service goes where the protected account is: ops if on.
      const opsOn = readOpsSettings(CONFIG_DIR).enabled;
      process.stdout.write(aiAccountSetupScript({ owner: me.username, ownerUid: me.uid, program, env, identity: id, opsOn }));
    });

  ai.command('serve')
    .description('Serve desktop.sock and keep the runner running (the AI account LaunchDaemon runs this)')
    .action(async () => {
      try {
        await runAiAccountServe();
      } catch (err) {
        console.error(err instanceof Error ? err.message : String(err));
        process.exit(1);
      }
    });

  ai.command('call')
    .description('Run one runner command in the AI account over desktop.sock (Factiii Desktop uses this)')
    .argument('<args...>', 'the command, after --')
    .allowUnknownOption()
    .action(async (args: string[]) => {
      try {
        process.exit(await callAi(aiIdentity()!, args, (text) => process.stdout.write(text)));
      } catch (err) {
        console.error(err instanceof Error ? err.message : String(err));
        process.exit(1);
      }
    });
}

/** `ai-account on/off`'s stop, start and hand-back: each answers in seconds,
 *  so a stuck AI account fails here instead of hanging `off`. */
const QUICK_CALL_MS = 60_000;

/** One command in the AI account over desktop.sock; its exit code. Without
 *  `timeoutMs`, callDesktopSocket's own (15 minutes, for long commands). */
async function callAi(id: AiIdentity, args: string[], out: (text: string) => void, timeoutMs?: number): Promise<number> {
  const paths = aiRunPaths(id);
  const token = fs.readFileSync(paths.token, 'utf-8').trim();
  return callDesktopSocket({ socketPath: paths.socket, peerDir: paths.peerDir, token, args, out, timeoutMs });
}

/** Rollback: the AI account's copy refreshed the pairing, so this copy's
 *  refresh token is spent and the server would end the pairing on seeing it
 *  again. Take the AI copy's tokens, if they are this runner's and owner's. */
async function handBack(id: AiIdentity): Promise<void> {
  let text = '';
  const code = await callAi(id, ['service', 'hand-back'], (t) => (text += t), QUICK_CALL_MS).catch(() => 1);
  const mine = readRunnerConfig();
  let back: unknown = null;
  try {
    back = JSON.parse(text);
  } catch {
    // Reported below.
  }
  if (!mine || (back as { token?: unknown } | null)?.token === mine.authToken) return;
  if (code !== 0 || !isUsableRefresh(back, mine.authToken)) {
    console.error("The AI account's runner did not hand its pairing back; this runner may need pairing again.");
    return;
  }
  writeRunnerConfig({ ...mine, authToken: back.token, refreshToken: back.refreshToken });
  console.log("This runner took its pairing back from the AI account.");
}

/** Rolled back: the move took this runner's login service down (bootout), so
 *  load it again, or the runner stays offline until the next login. One that
 *  is already loaded makes bootstrap fail, which is fine. */
function startOwnService(): void {
  const label = launchdLabel();
  const plist = path.join(os.homedir(), 'Library/LaunchAgents', `${label}.plist`);
  if (process.platform !== 'darwin' || !fs.existsSync(plist)) return;
  try {
    execFileSync('launchctl', ['bootstrap', `gui/${os.userInfo().uid}`, plist], { stdio: 'ignore', timeout: QUICK_CALL_MS });
    console.log('This runner is running again from its login service.');
  } catch {
    // Already loaded.
  }
}

/** The script stops the runner's login service; one the app started on its
 *  own (detached, its own process group) is stopped here, as its user,
 *  before the copy: two copies on one pairing would end it. */
function stopOwnRunner(dir: string): boolean {
  try {
    const state = parseRunnerOnline(fs.readFileSync(path.join(dir, RUNNER_ONLINE_FILE), 'utf-8'));
    if (!state || !readRunnerOnline(dir).running) return false;
    const pgid = Number(execFileSync('ps', ['-o', 'pgid=', '-p', String(state.pid)], { encoding: 'utf-8' }).trim());
    if (pgid > 1) process.kill(-pgid, 'SIGTERM');
    return pgid > 1;
  } catch {
    return false;
  }
}

/** This runner's own `start`, as this process was run (the app's shim sets
 *  these), for the move script to start it again if the move fails. */
function restartCommand(): string {
  const env = ['FACTIII_RUNNER_DIR', 'ELECTRON_RUN_AS_NODE', 'FACTIII_BUNDLED_RUNNER', 'FACTIII_API_URL', 'FACTIII_TOOLS_DIR']
    .filter((k) => /^[\w.\-/ :]+$/.test(process.env[k] ?? ''))
    .map((k) => `${k}='${process.env[k]}'`);
  return ['env', ...env, `'${checked('node', process.execPath)}'`, `'${checked('runner', path.resolve(process.argv[1] ?? ''))}'`, 'start'].join(' ');
}

/** tmux sessions of this runner whose folder is in `dir` (nukeHost.ts's listing). */
function sessionsIn(dir: string): string[] {
  try {
    return execFileSync('tmux', ['-L', tmuxSocketName(), 'list-sessions', '-F', '#{session_name}\t#{session_path}'], {
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore']
    })
      .split('\n')
      .map((line) => line.split('\t'))
      .filter(([name, at]) => name && at && (at === dir || at.startsWith(`${dir}/`)))
      .map(([name]) => name!);
  } catch {
    return [];
  }
}

function migrateOutput(id: AiIdentity, opts: { plan?: boolean; script?: boolean; removeOld?: boolean; from?: string; to?: string }): string {
  if (process.platform !== 'darwin') throw new Error('The AI account is macOS only for now.');
  const rehearsal = !!(opts.from || opts.to);
  const from = path.resolve(opts.from ?? CONFIG_DIR);
  const to = opts.to ? path.resolve(opts.to) : aiRunnerDirOf(id);
  const me = os.userInfo();
  const opsOn = readOpsSettings(from).enabled;
  const plan = migrationPlan({
    from,
    to,
    protectedTo: opsOn ? storeRunnerDirOf(id, true, me.username) : null,
    sessions: sessionsIn(from),
    vaultSearchCommand: vaultSearchCommand(id, opsOn, me.username)
  });
  if (opts.removeOld) {
    const settings = readAiAccountSettings(from, process.platform, id);
    if (!settings.enabled || !settings.migratedAt) throw new Error('This runner has not moved to the AI account (ai-account.json has no migratedAt).');
    return removeOldScript(plan);
  }
  if (!opts.script) return `${JSON.stringify(plan, null, 2)}\n`;
  const stopped = !rehearsal && stopOwnRunner(from);
  // The at-rest key goes over in a 0600 file of this account; the script
  // puts it in the AI account's keychain and deletes it.
  const key = readAtRestKey(keychainAccount({ FACTIII_RUNNER_DIR: from }));
  if (!key) throw new Error("This runner's at-rest key is not in your Keychain, so its config could not be read in the AI account.");
  fs.writeFileSync(path.join(from, KEY_HANDOFF), `${key}\n`, { mode: 0o600 });
  return migrationScript(plan, {
    identity: id,
    owner: me.username,
    ownerUid: me.uid,
    personLabel: launchdLabel({ FACTIII_RUNNER_DIR: from }),
    // keychain.ts's account as the AI side computes it (its own home's default dir).
    toAccount: keychainAccount(id === PROD_AI && !opts.to ? {} : { FACTIII_RUNNER_DIR: to }),
    opsUser: id.ops.user,
    rehearsal,
    restart: stopped ? restartCommand() : null
  });
}
