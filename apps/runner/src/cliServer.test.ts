import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

// `setup` and `connect` pair against `--server`, else FACTIII_API_URL, else
// production. Each stub answers 500, so pairing stops right after the call.
const stub = async () => {
  const hits: string[] = [];
  const server = http.createServer((req, res) => {
    hits.push(req.url ?? '');
    res.statusCode = 500;
    res.end('{}');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return { hits, server, url: `http://127.0.0.1:${port}` };
};

const runCli = (args: string[], env: NodeJS.ProcessEnv) =>
  new Promise<void>((resolve) => {
    const child = spawn(
      process.execPath,
      ['--import', 'tsx', path.join(__dirname, 'cli.ts'), ...args],
      { env: { ...process.env, ...env }, stdio: 'ignore' }
    );
    child.on('exit', () => resolve());
  });

describe('connect picks its server', () => {
  let fromEnv: Awaited<ReturnType<typeof stub>>;
  let fromFlag: Awaited<ReturnType<typeof stub>>;
  let home: string;

  before(async () => {
    fromEnv = await stub();
    fromFlag = await stub();
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-cli-'));
  });

  after(() => {
    fromEnv.server.close();
    fromFlag.server.close();
    fs.rmSync(home, { recursive: true, force: true });
  });

  it('uses FACTIII_API_URL when no flag is given', async () => {
    await runCli(['connect', '--name', 'test', '--json'], {
      HOME: home,
      FACTIII_API_URL: fromEnv.url
    });
    assert.ok(fromEnv.hits.length > 0);
  });

  it('lets an explicit --server win', async () => {
    // Its own env stub: a request the first test's CLI left in flight can
    // land on fromEnv after that CLI exits (seen under a loaded full run).
    const unused = await stub();
    try {
      await runCli(
        ['connect', '--server', fromFlag.url, '--name', 'test', '--json'],
        { HOME: home, FACTIII_API_URL: unused.url }
      );
      assert.ok(fromFlag.hits.length > 0);
      assert.equal(unused.hits.length, 0);
    } finally {
      unused.server.close();
    }
  });
});
