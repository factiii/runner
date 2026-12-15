// What the daemon and the Vault's database process (dbChild.ts) say to each
// other. A batch is one transaction; id 0 is the child's "ready" (or why it
// could not start).

export type Statement = {
  sql: string;
  params?: unknown[];
  /** Run as a script: several statements, no parameters (a migration). */
  exec?: boolean;
};

export type DbRequest =
  | { id: number; op: 'batch'; statements: Statement[] }
  /** The whole data folder as a gzip tarball (PGlite's dumpDataDir), for
   *  the sealed Vault to encrypt and write (vault-core's sealedDb.ts). Answers `value`. */
  | { id: number; op: 'dump' }
  /** The child's resident memory, in bytes. Answers `value`. */
  | { id: number; op: 'rss' }
  | { id: number; op: 'close' };

/** The first message to a child started with `--load` (a sealed Vault's
 *  in-memory database): the dump to start from, or null for a new one. */
export type DbLoad = { op: 'load'; data: Uint8Array | null };

export type DbReply =
  | { id: number; ok: true; results: unknown[][] }
  | { id: number; ok: true; value: unknown }
  | { id: number; ok: false; error: string };
