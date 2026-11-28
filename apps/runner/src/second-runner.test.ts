import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { hostTarget } from '@shared/all/helpers/board-agent-core/exec';
import { stopLoginExec } from '@shared/all/helpers/board-agent-core/login-exec';
import {
  allocateSessionPorts,
  SECOND_RUNNER_PORTS
} from '@shared/all/helpers/board-agent-core/port-blocks';
import {
  defaultRunnerDir,
  isSecondRunner,
  RUNNER_DIR_ENV,
  serviceNameSuffix,
  tmuxSocketName
} from '@shared/all/helpers/board-agent-core/runner-dir';
import {
  resurrectSave,
  tmuxCli
} from '@shared/all/helpers/board-agent-core/tmux';
import type { ExecTarget } from '@shared/all/helpers/board-agent-core/exec';

import type { CleanupIo } from './cleanup';
import type { DiskIo } from './diskCaches';
import { nukeSessionRefusal } from './nuke';
import { stopTmuxSessionsIn } from './nukeHost';
import { opsCommandRefusal } from './ops/cli';
import { readOpsSettings } from './ops/settings';
import { findPart, removableTools } from './parts';
import { resolveServer } from './remote/api';
import { machineCleanup, stopForMemory } from './runnerParts';
import { installLatest, latestAvailable } from './selfUpdate';
import { readStatusPage, sendBeat } from './statusPage';

// Factiii Dev runs beside the real runner on one Mac. The default runner's
// names are a compatibility contract: changing one orphans live sessions on
// an update. A second runner must never reach them.

const SECOND = '/private/tmp/factiii-second-runner';
const saved = process.env[RUNNER_DIR_ENV];

function fakeTarget(root: string): { target: ExecTarget; ran: string[] } {
  const ran: string[] = [];
  const target = {
    paths: { root },
    sh: async (cmd: string) => {
      ran.push(cmd);
      return '';
    }
  } as unknown as ExecTarget;
  return { target, ran };
}

describe('second runner isolation', () => {
  beforeEach(() => {
    delete process.env[RUNNER_DIR_ENV];
  });
  afterEach(() => {
    if (saved === undefined) delete process.env[RUNNER_DIR_ENV];
    else process.env[RUNNER_DIR_ENV] = saved;
  });

  it('pins every name of the default runner', async () => {
    assert.equal(tmuxSocketName({}), 'factiii');
    assert.equal(tmuxSocketName({ [RUNNER_DIR_ENV]: defaultRunnerDir() }), 'factiii');
    assert.equal(tmuxSocketName({ [RUNNER_DIR_ENV]: `${defaultRunnerDir()}/` }), 'factiii');
    assert.equal(isSecondRunner({}), false);

    const root = path.join(defaultRunnerDir(), 'board');
    const { target, ran } = fakeTarget(root);
    assert.equal(tmuxCli(target), `tmux -L factiii -f ${root}/tmux.conf`);
    await stopLoginExec(target, 'claude', 'board');
    assert.ok(ran.some((c) => c.includes('-L factiii') && c.includes('kill-session -t factiii-login-claude-board')));

    ran.length = 0;
    await resurrectSave(target);
    assert.ok(ran.some((c) => c.includes('@resurrect-dir') && c.includes(`${defaultRunnerDir()}/tmux-resurrect-state`)));
    assert.ok(ran.some((c) => c.includes(`${defaultRunnerDir()}/tmux-plugins/tmux-resurrect/scripts/save.sh`)));
    assert.ok(ran.every((c) => c.startsWith('tmux -L factiii -f ')));

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'second-runner-'));
    assert.equal(hostTarget(dir).stateEnv()[RUNNER_DIR_ENV], undefined);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('gives a second runner its own socket, resurrect dir and session env', async () => {
    process.env[RUNNER_DIR_ENV] = SECOND;
    const socket = `factiii-${serviceNameSuffix(SECOND)}`;
    assert.equal(tmuxSocketName(), socket);
    const { target, ran } = fakeTarget(`${SECOND}/board`);
    assert.equal(tmuxCli(target), `tmux -L ${socket} -f ${SECOND}/board/tmux.conf`);
    await resurrectSave(target);
    assert.ok(ran.every((c) => c.startsWith(`tmux -L ${socket} `)));
    assert.ok(ran.some((c) => c.includes(`${SECOND}/tmux-resurrect-state`)));
    assert.equal(hostTarget(`${SECOND}/board`).stateEnv()[RUNNER_DIR_ENV], SECOND);
    assert.match(
      nukeSessionRefusal({ TMUX: `/private/tmp/tmux-501/${socket},1,0` }) ?? '',
      /Refusing/
    );
  });

  it('stops only sessions on its own socket', async () => {
    process.env[RUNNER_DIR_ENV] = SECOND;
    const seen: string[][] = [];
    await stopTmuxSessionsIn(SECOND, async (bin, args) => {
      seen.push([bin, ...args]);
      return { code: 1, output: '' };
    });
    assert.deepEqual(seen[0]?.slice(0, 3), ['tmux', '-L', tmuxSocketName()]);
    assert.notEqual(seen[0]?.[2], 'factiii');
  });

  it('draws ports below the range the main runner gets from the OS', async () => {
    process.env[RUNNER_DIR_ENV] = SECOND;
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'second-ports-'));
    const ports = await allocateSessionPorts(path.join(parent, 'board'), 's1', {
      isFree: async () => true
    });
    assert.ok(ports.every((p) => p >= SECOND_RUNNER_PORTS.min && p <= SECOND_RUNNER_PORTS.max));
    assert.ok(SECOND_RUNNER_PORTS.max < 32768);
    fs.rmSync(parent, { recursive: true, force: true });
  });

  it('gives a runner with no ops identity no ops user, whatever its settings file says', () => {
    for (const name of ['on', 'off', 'status', 'setup-script', 'teardown-script', 'stage', 'call', 'apply-update', 'remove-old-copies', 'serve', 'plists']) {
      assert.ok(opsCommandRefusal(name, null), name);
    }

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'second-ops-'));
    fs.writeFileSync(path.join(dir, 'ops.json'), JSON.stringify({ enabled: true, runDir: '/x' }));
    assert.equal(readOpsSettings(dir, 'darwin').enabled, true);
    process.env[RUNNER_DIR_ENV] = SECOND;
    assert.equal(readOpsSettings(dir, 'darwin').enabled, false);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('never falls back to the production server', () => {
    const env = process.env.FACTIII_API_URL;
    delete process.env.FACTIII_API_URL;
    try {
      assert.equal(resolveServer(), 'https://api.factiii.com');
      process.env[RUNNER_DIR_ENV] = SECOND;
      assert.throws(() => resolveServer(undefined, () => undefined), /will not use production/);
      assert.equal(resolveServer(undefined, () => 'https://api-x.factiii.org/'), 'https://api-x.factiii.org');
      assert.equal(resolveServer('https://flag.example'), 'https://flag.example');
    } finally {
      if (env !== undefined) process.env.FACTIII_API_URL = env;
    }
  });

  it('never sends a status heartbeat', async () => {
    process.env[RUNNER_DIR_ENV] = SECOND;
    assert.equal(readStatusPage(), null);
    await assert.rejects(
      sendBeat({ url: 'https://status.factiii.com', token: 't' }, { runner: 'r', version: '1', level: 'ok' }),
      /second runner/
    );
  });

  it('refuses machine-wide cleanups and removals', async () => {
    const base = { unusedModels: () => [{ id: 'm', bytes: 1 }] } as unknown as CleanupIo;
    const disk = {} as DiskIo;
    const second = machineCleanup(base, disk, true);
    assert.equal(second.caches, undefined);
    assert.equal(second.clearCache, undefined);
    assert.deepEqual(second.unusedModels(), []);
    assert.ok(machineCleanup(base, disk, false).caches);

    const part = findPart('local-ai');
    const ledger = [...part.requires];
    assert.deepEqual(removableTools(part, ledger, []), part.requires.filter((t) => t !== 'node' && t !== 'git' && t !== 'script'));

    process.env[RUNNER_DIR_ENV] = SECOND;
    assert.deepEqual(removableTools(part, ledger, []), []);
    const lines: string[] = [];
    assert.equal(await stopForMemory('simulators', (l) => lines.push(l)), false);
    assert.match(lines[0] ?? '', /second runner/);
    assert.equal(await latestAvailable(), null);
    assert.equal(await installLatest(), false);
  });
});
