import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';

import { newMasterKey } from '@shared/vault-core/crypto';
import { openSealedVaultDb } from '@shared/vault-core/sealedDb';

import { openVaultDb, type VaultDb } from './db';

// The Vault's database process never talks to the network
// (.specs/runner-vault.md "vault-core"). vault-core's own noNetwork.test.ts
// reads its code; this one runs the real process (dbChild.ts with PGlite and
// pgvector, started by db.ts as the daemon starts it) with every way out of
// the machine trapped, and fails if open, write, read, search, dump or close
// reaches for one.
//
// The trap is a script Node loads before anything else in every process this
// test starts (NODE_OPTIONS --require, which a forked child inherits). It
// replaces the calls a connection has to go through, so a library's own
// require of net or tls gets the trapped ones too: net (tls, http, https,
// http2 and fetch all connect through net.Socket), dns, dgram, and the
// globals. A trapped call is written to a log and throws.
//
// One caller is refused but not counted: tsx, which runs this TypeScript in
// the test and is not in the built vault-db.js, tries a local pipe of its own
// when it loads.

const ENGINE = path.resolve(__dirname, '../..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-no-network-'));
const trapFile = path.join(tmp, 'trap.cjs');
const logFile = path.join(tmp, 'trap.log');

const TRAP = `
const fs = require('node:fs');
const log = (line) => fs.appendFileSync(${JSON.stringify(logFile)}, line + '\\n');
const trap = (name) => function trapped() {
  const stack = String(new Error().stack);
  const kind = stack.includes('/tsx/dist/') ? 'loader' : 'refused';
  log(kind + ' ' + process.pid + ' ' + name + ' ' + stack.split('\\n').slice(2, 6).join(' | '));
  throw new Error('Network call refused: ' + name);
};
const replace = (owner, ownerName, names) => {
  for (const name of names) if (typeof owner[name] === 'function') owner[name] = trap(ownerName + '.' + name);
};
const lookups = (owner) => Object.keys(owner).filter((name) => /^(lookup|resolve|reverse)/.test(name));

const net = require('node:net');
replace(net.Socket.prototype, 'net.Socket', ['connect']);
replace(net.Server.prototype, 'net.Server', ['listen']);
const dgram = require('node:dgram');
replace(dgram.Socket.prototype, 'dgram.Socket', ['send', 'connect', 'bind']);
const dns = require('node:dns');
replace(dns, 'dns', lookups(dns));
replace(dns.promises, 'dns.promises', lookups(dns.promises));
replace(dns.Resolver.prototype, 'dns.Resolver', lookups(dns.Resolver.prototype));
replace(dns.promises.Resolver.prototype, 'dns.promises.Resolver', lookups(dns.promises.Resolver.prototype));
replace(require('node:tls'), 'tls', ['connect']);
replace(require('node:http'), 'http', ['request', 'get']);
replace(require('node:https'), 'https', ['request', 'get']);
replace(require('node:http2'), 'http2', ['connect']);
replace(globalThis, 'globalThis', ['fetch', 'WebSocket', 'EventSource']);
log('loaded ' + process.pid + ' ' + (process.argv[1] || ''));
`;

/** One of each call the trap covers, each caught, so every one is tried. */
const CALLS = `
const attempts = [
  () => require('node:net').connect(9, '127.0.0.1'),
  () => require('node:net').createServer().listen(0),
  () => require('node:tls').connect(443, 'example.invalid'),
  () => require('node:http').get('http://example.invalid/'),
  () => require('node:https').request('https://example.invalid/'),
  () => require('node:http2').connect('https://example.invalid'),
  () => require('node:dns').lookup('example.invalid', () => undefined),
  () => require('node:dns').promises.resolve4('example.invalid'),
  () => new (require('node:dns').Resolver)().resolve4('example.invalid', () => undefined),
  () => require('node:dgram').createSocket('udp4').send('x', 9, '127.0.0.1'),
  () => fetch('https://example.invalid/'),
  () => new WebSocket('wss://example.invalid/')
];
for (const attempt of attempts) {
  try {
    attempt();
    process.exitCode = 1;
  } catch {}
}
`;

const logged = () => (fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean) : []);
const refused = () => logged().filter((line) => line.startsWith('refused '));

describe("the Vault's database process and the network", () => {
  let nodeOptions: string | undefined;
  before(() => {
    fs.writeFileSync(trapFile, TRAP);
    nodeOptions = process.env.NODE_OPTIONS;
    process.env.NODE_OPTIONS = `${nodeOptions ?? ''} --require "${trapFile}"`.trim();
  });
  beforeEach(() => fs.rmSync(logFile, { force: true }));
  after(() => {
    if (nodeOptions === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = nodeOptions;
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('the trap refuses every kind of network call', async () => {
    const script = path.join(tmp, 'calls.cjs');
    fs.writeFileSync(script, CALLS);
    const child = fork(script, [], { execArgv: [], stdio: 'ignore' });
    const [code] = await once(child, 'exit');
    assert.equal(code, 0, 'a network call was not refused');
    const names = refused().map((line) => line.split(' ')[2]);
    assert.deepEqual(names, [
      'net.Socket.connect',
      'net.Server.listen',
      'tls.connect',
      'http.get',
      'https.request',
      'http2.connect',
      'dns.lookup',
      'dns.promises.resolve4',
      'dns.Resolver.resolve4',
      'dgram.Socket.send',
      'globalThis.fetch',
      'globalThis.WebSocket'
    ]);
  });

  /** Write, read, search by words and by meaning, the Prisma driver's path,
   *  and a dump: what the daemon asks of the process. */
  const work = async (db: VaultDb) => {
    await db.batch([
      { sql: 'CREATE TABLE "Probe" ("id" INT PRIMARY KEY, "text" TEXT, "embedding" vector(3))', exec: true },
      { sql: 'INSERT INTO "Probe" VALUES (1, $1, $2::vector)', params: ['a quiet note', '[1,0,0]'] },
      { sql: 'INSERT INTO "Probe" VALUES (2, $1, $2::vector)', params: ['another one', '[0,1,0]'] }
    ]);
    assert.equal((await db.query('SELECT * FROM "Probe"')).length, 2);
    const byWords = await db.query<{ id: number }>('SELECT "id" FROM "Probe" WHERE "text" ILIKE $1', ['%quiet%']);
    assert.deepEqual(byWords, [{ id: 1 }]);
    const byMeaning = await db.query<{ id: number }>(
      'SELECT "id" FROM "Probe" ORDER BY "embedding" <=> $1::vector LIMIT 1',
      ['[0,0.9,0.1]']
    );
    assert.deepEqual(byMeaning, [{ id: 2 }]);
    await db.driver({ op: 'queryRaw', query: { sql: 'SELECT COUNT(*) FROM "Probe"', args: [], argTypes: [] } });
    assert.ok((await db.dump()).length > 0);
  };

  /** The database process ran under the trap and no process tripped it. */
  const assertQuiet = (processes: number) => {
    const children = logged().filter((line) => line.startsWith('loaded ') && line.includes('dbChild'));
    assert.equal(children.length, processes, 'the database process did not load the trap');
    assert.deepEqual(refused(), []);
  };

  it('a database on disk opens, writes, reads, searches and closes without one', async () => {
    const db = await openVaultDb({ dataDir: path.join(tmp, 'db'), engineDir: ENGINE });
    await work(db);
    await db.close();
    assertQuiet(1);
  });

  it('so does the encrypted Vault, saved and opened again', async () => {
    const key = newMasterKey();
    const open = () =>
      openSealedVaultDb({
        open: (load) => openVaultDb({ dataDir: 'memory://', engineDir: ENGINE, load }),
        dumpPath: path.join(tmp, 'db.sealed'),
        key: () => key,
        log: () => undefined,
        quietMs: 50,
        maxMs: 400
      });
    const db = await open();
    await work(db);
    await db.close();
    const again = await open();
    assert.equal((await again.query('SELECT * FROM "Probe"')).length, 2);
    await again.close();
    assertQuiet(2);
  });
});
