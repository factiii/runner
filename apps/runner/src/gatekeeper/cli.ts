import path from 'node:path';

import type { Command } from 'commander';

import { CONFIG_DIR } from '../paths';
import { buildCalfree, calfree } from './calendar';
import { aiAccountGatekeeper, callGatekeeper, readAudit, runGatekeeperServe } from './serve';

// `factiii-runner gatekeeper ...` (.specs/ai-account.md "Gatekeeper"): the
// service its LaunchAgent runs in the person's account, the person's
// Calendar permission and audit log, and a call from the AI account.

const machineCalfree = () => calfree(() => buildCalfree(path.join(__dirname, '..', 'native'), path.join(CONFIG_DIR, 'bin')));

const fail = (err: unknown): never => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
};

export function registerGatekeeperCommands(program: Command): void {
  const gate = program.command('gatekeeper').description("The gatekeeper: what of yours the AI account may see (Calendar free/busy), from your account");

  gate
    .command('serve')
    .description('Serve gatekeeper.sock (its LaunchAgent runs this in your account)')
    .action(async () => {
      try {
        const served = await runGatekeeperServe(machineCalfree());
        const stop = () => void served.close().then(() => process.exit(0));
        process.on('SIGTERM', stop);
        process.on('SIGINT', stop);
      } catch (err) {
        fail(err);
      }
    });

  gate
    .command('status')
    .description("The Calendar permission (never asks)")
    .action(async () => {
      try {
        console.log(`Calendar: ${await machineCalfree().status()}`);
      } catch (err) {
        fail(err);
      }
    });

  gate
    .command('calendar-allow')
    .description('Let the gatekeeper read your Calendar for free/busy (macOS asks once)')
    .action(async () => {
      try {
        const cal = machineCalfree();
        const status = await cal.status();
        console.log(status === 'full' ? 'Calendar: allowed.' : `Calendar: ${await cal.request()}`);
      } catch (err) {
        fail(err);
      }
    });

  gate
    .command('audit')
    .description('What crossed to the AI account, newest last')
    .option('--json', 'print JSON')
    .option('--limit <n>', 'how many lines', '50')
    .action((opts: { json?: boolean; limit: string }) => {
      const lines = readAudit(CONFIG_DIR, Number(opts.limit) || 50);
      if (opts.json) return void process.stdout.write(`${JSON.stringify(lines)}\n`);
      for (const l of lines) console.log(`${l.at}  ${l.op}  ${l.board || '-'}  ${l.asked ?? ''}  → ${l.result}`);
    });

  gate
    .command('call')
    .description('Call the gatekeeper from the AI account, as an agent tool does')
    .argument('<method>', 'calendar-free')
    .argument('[args]', 'its arguments as JSON, e.g. {"minMinutes":60}')
    .action(async (method: string, args?: string) => {
      const sock = aiAccountGatekeeper();
      if (!sock) fail('The gatekeeper is called from the AI account, with the AI account on.');
      try {
        const out = await callGatekeeper(sock!, method, { args: args ? (JSON.parse(args) as unknown) : {}, ctx: { board: '', session: 'cli' } });
        process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
      } catch (err) {
        fail(err);
      }
    });
}
