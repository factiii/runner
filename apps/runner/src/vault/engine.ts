import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import type { RunnerStoreName } from '@shared/all/domains/electron';

// Where the Vault lives, and its database engine (PGlite), which the runner
// package does not carry: adding the Vault part installs it, removing the
// part removes it, and the files stay.
//
// Under `<runner dir>/parts/vault`, not `<runner dir>/vault`: a board's
// folder is `<runner dir>/<slug>`, and a board may be called "vault".

export const VAULT_ENGINE_PACKAGE = '@electric-sql/pglite';
/** Pinned: the version the repo tests against (the lockfile's). */
export const VAULT_ENGINE_VERSION = '0.4.3';

type VaultPaths = { root: string; engine: string; db: string; objects: string };

export function vaultPaths(runnerDir: string): VaultPaths {
  const root = path.join(runnerDir, 'parts', 'vault');
  return {
    // The keys, the sealed dump and the migration's journal live here
    // (sealMigration.ts `sealPaths`).
    root,
    engine: path.join(root, 'engine'),
    db: path.join(root, 'db'),
    objects: path.join(root, 'objects')
  };
}

/** One store's own database and files folder (.specs/runner-vault.md "Two
 *  stores"). The engine is one install, shared by both. */
export type StorePaths = { db: string; objects: string };

/**
 * Where a store lives. The Vault keeps `parts/vault/db` and `objects`, where
 * it always was. Runner is a second database and folder beside it,
 * under `parts/runner-storage`, never inside the Vault's: two folders, so no
 * query, search or index of one can reach the other's rows.
 */
export function storePaths(runnerDir: string, store: RunnerStoreName): StorePaths {
  if (store === 'vault') {
    const { db, objects } = vaultPaths(runnerDir);
    return { db, objects };
  }
  const root = path.join(runnerDir, 'parts', 'runner-storage');
  return { db: path.join(root, 'db'), objects: path.join(root, 'objects') };
}

const installedVersion = (engineDir: string, name: string): unknown => {
  try {
    return (
      JSON.parse(
        fs.readFileSync(path.join(engineDir, 'node_modules', name, 'package.json'), 'utf-8')
      ) as { version?: unknown }
    ).version;
  } catch {
    return null;
  }
};

/** The pinned engine is in its folder. */
export function engineInstalled(engineDir: string): boolean {
  return installedVersion(engineDir, VAULT_ENGINE_PACKAGE) === VAULT_ENGINE_VERSION;
}

const npmInstall = (engineDir: string) =>
  new Promise<void>((resolve, reject) => {
    execFile(
      'npm',
      ['install', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'],
      { cwd: engineDir, timeout: 10 * 60_000 },
      (err, _stdout, stderr) => {
        if (err) {
          reject(new Error(`npm install failed: ${stderr.trim().split('\n').pop() ?? err.message}`));
        } else {
          resolve();
        }
      }
    );
  });

const writeEngineManifest = (engineDir: string) =>
  // Its own package.json, so npm does not walk up into another project.
  fs.writeFileSync(
    path.join(engineDir, 'package.json'),
    `${JSON.stringify(
      {
        name: 'factiii-runner-vault-engine',
        private: true,
        dependencies: { [VAULT_ENGINE_PACKAGE]: VAULT_ENGINE_VERSION }
      },
      null,
      2
    )}\n`
  );

/** `npm install` of the pinned engine into its own folder, scripts off. Pure
 *  JavaScript and WebAssembly: nothing is compiled, and no root is needed. */
export async function installEngine(
  engineDir: string,
  onLine: (line: string) => void
): Promise<void> {
  fs.mkdirSync(engineDir, { recursive: true, mode: 0o700 });
  writeEngineManifest(engineDir);
  onLine(`Installing the vault database (${VAULT_ENGINE_PACKAGE} ${VAULT_ENGINE_VERSION})…`);
  await npmInstall(engineDir);
  if (!engineInstalled(engineDir)) throw new Error('The vault database did not install.');
  onLine('The vault database is installed.');
}

/** Remove the engine only. The database and the files are the owner's. */
export function removeEngine(engineDir: string, onLine: (line: string) => void): void {
  fs.rmSync(engineDir, { recursive: true, force: true });
  onLine('Removed the vault database engine. Your vault’s files stay on this machine; add the Vault again to open them.');
}
