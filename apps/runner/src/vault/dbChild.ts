import { createRequire } from 'node:module';
import path from 'node:path';

import type { DbLoad, DbReply, DbRequest } from './dbProtocol';

// The Vault's database process: PGlite (Postgres in WebAssembly, with
// pgvector) on `<runner dir>/vault/db`, answering the daemon over IPC.
//
// Its own process so its memory is its own: the daemon starts it with
// `--liftoff-only`, which keeps V8 from compiling the 9 MB WebAssembly module
// a second time with its optimizing compiler, and stops it when the vault has
// been idle a while. Measured on this built file (dist/vault-db.js) on
// 2026-10-29, Node 24.22 on Apple silicon: about 1.0 GB resident once open
// (950 MB footprint), on memory:// or on disk, against about 1.6 GB without
// the flag; the migrations and a router workload add nothing to speak of
// (.specs/runner-vault.md → Database). An earlier note here said about
// 110 MB; that is not what it takes.
//
// PGlite is not part of the runner package. Adding the Vault part installs it
// into its own folder (vaultEngine.ts), and this loads it from there.
//
// It answers the runner's own SQL in batches (db.ts `query`/`batch`).

type Tx = {
  query(sql: string, params?: unknown[]): Promise<{ rows: unknown[] }>;
  exec(sql: string): Promise<unknown>;
};

type Pglite = Tx & {
  transaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T>;
  dumpDataDir(compression?: 'gzip' | 'none' | 'auto'): Promise<Blob>;
  close(): Promise<void>;
};

type PgliteLoaded = {
  PGlite: {
    create(dataDir: string, options: { extensions: object; loadDataDir?: Blob }): Promise<Pglite>;
  };
};

const send = (reply: DbReply) => process.send?.(reply);

async function main(): Promise<void> {
  const [dataDir, engineDir, mode] = process.argv.slice(2);
  if (!dataDir || !engineDir || !process.send) {
    throw new Error('Usage: vault-db <data dir> <engine dir> [--load], as a forked child.');
  }
  // A sealed Vault (vault-core's sealedDb.ts) runs in memory: its decrypted dump comes
  // over IPC as the first message, and only ever lives in this process.
  const loaded = mode === '--load' ? await firstLoad() : null;
  const load = createRequire(path.join(engineDir, 'package.json'));
  const pglite = load('@electric-sql/pglite') as PgliteLoaded;
  const { vector } = load('@electric-sql/pglite/vector') as { vector: object };
  const db = await pglite.PGlite.create(dataDir, {
    extensions: { vector },
    ...(loaded ? { loadDataDir: new Blob([loaded as Uint8Array<ArrayBuffer>]) } : {})
  });
  // Times are kept as the server's Prisma writes them: UTC with no zone
  // (posts.ts `utc`). PGlite starts in the machine's zone, so every
  // CURRENT_TIMESTAMP, written or as a column default, was local time read
  // back as UTC: a file categorized in Chicago said so six hours early.
  await db.exec("SET TIME ZONE 'UTC'");

  // One batch at a time, in the order sent: PGlite has one connection, and
  // a batch is one transaction on it.
  let queue = Promise.resolve();
  process.on('message', (request: DbRequest) => {
    queue = queue.then(async () => {
      try {
        if (request.op === 'close') {
          await db.close();
          send({ id: request.id, ok: true, results: [] });
          process.exit(0);
        }
        if (request.op === 'rss') {
          send({ id: request.id, ok: true, value: process.memoryUsage().rss });
          return;
        }
        if (request.op === 'dump') {
          // In the queue, so no batch is half done.
          const blob = await db.dumpDataDir('gzip');
          send({ id: request.id, ok: true, value: new Uint8Array(await blob.arrayBuffer()) });
          return;
        }
        const results = await db.transaction(async (tx) => {
          const out: unknown[][] = [];
          for (const statement of request.statements) {
            if (statement.exec) {
              await tx.exec(statement.sql);
              out.push([]);
            } else {
              out.push((await tx.query(statement.sql, statement.params)).rows);
            }
          }
          return out;
        });
        send({ id: request.id, ok: true, results });
      } catch (err) {
        send({
          id: request.id,
          ok: false,
          error: err instanceof Error ? err.message : String(err)
        });
      }
    });
  });
  // Ctrl-C in the runner's terminal reaches this process too. The daemon
  // decides when it ends: a sealed Vault's last dump is asked of it first.
  process.on('SIGINT', () => undefined);
  // The daemon went away: nothing is left to answer.
  process.on('disconnect', () => {
    void db.close().finally(() => process.exit(0));
  });
  send({ id: 0, ok: true, results: [] });
}

/** The dump a `--load` child starts from (dbProtocol.ts `DbLoad`). */
function firstLoad(): Promise<Uint8Array | null> {
  return new Promise((resolve) => {
    const onMessage = (message: DbLoad) => {
      if (message?.op !== 'load') return;
      process.off('message', onMessage);
      resolve(message.data ? new Uint8Array(message.data) : null);
    };
    process.on('message', onMessage);
  });
}

main().catch((err: unknown) => {
  send({ id: 0, ok: false, error: err instanceof Error ? err.message : String(err) });
  process.exit(1);
});
