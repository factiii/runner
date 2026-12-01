import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import type { RunnerService } from '@shared/all/domains/electron';

import { collectServers, parseComposeLabels, parsePm2Recipes, serverChecklist } from './migrateServers';

const svc = (kind: RunnerService['kind'], name: string, ports: number[] = []): RunnerService => ({
  kind,
  name,
  detail: '',
  running: true,
  ports
});

describe('migration servers', () => {
  it('reads compose projects off the container labels', () => {
    const got = parseComposeLabels('pg\tapp\t/w/app\tdocker-compose.yml,extra.yml\nloose\t\t\t\n');
    assert.deepEqual(got.get('pg'), { project: 'app', files: ['/w/app/docker-compose.yml', '/w/app/extra.yml'] });
    assert.equal(got.has('loose'), false);
  });

  it('reads how pm2 started each process, leaving its environment behind', () => {
    const got = parsePm2Recipes(
      JSON.stringify([
        { name: 'api', pm2_env: { pm_exec_path: '/w/api.js', pm_cwd: '/w', args: ['--port', '3000'], exec_interpreter: 'node', env: { SECRET: 'x' } } }
      ])
    );
    assert.deepEqual(got.get('api'), { kind: 'pm2', name: 'api', script: '/w/api.js', cwd: '/w', args: ['--port', '3000'] });
  });

  it('groups a compose project, carries its files, and lists a plain container with no recipe', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mig-srv-'));
    await fs.writeFile(path.join(dir, 'compose.yml'), 'services: {}');
    const run = async (bin: string) =>
      bin === 'docker'
        ? { code: 0, output: `pg\tapp\t${dir}\tcompose.yml\nredis\tapp\t${dir}\tcompose.yml\nloose\t\t\t` }
        : { code: 1, output: '' };
    const servers = await collectServers(
      [svc('docker', 'pg', [5432]), svc('docker', 'redis', [6379]), svc('docker', 'loose'), svc('launchd', 'com.factiii.runner')],
      run
    );
    assert.deepEqual(
      servers.map((s) => [s.id, s.names, s.ports, s.recipe?.kind ?? null]),
      [
        ['compose:app', ['pg', 'redis'], [5432, 6379], 'compose'],
        ['docker:loose', ['loose'], [], null]
      ]
    );
    const list = serverChecklist(servers, [svc('docker', 'redis')]);
    assert.deepEqual(
      list.map((s) => [s.id, s.running, s.command]),
      [
        ['compose:app', true, `docker compose -p app -f ${path.join(dir, 'compose.yml')} up -d`],
        ['docker:loose', false, null]
      ]
    );
  });
});
