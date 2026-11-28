import { build } from 'esbuild';
import { writeFileSync, readFileSync } from 'fs';

await build({
  entryPoints: ['src/cli.ts'],
  bundle: true,
  platform: 'node',
  target: 'node20',
  outfile: 'dist/cli.js',
  format: 'cjs',
  // node-datachannel: prebuilt native; pulls in optional
  // cpu-features native bindings that esbuild can't follow. Both stay as runtime
  // requires.
  // supports-color: an optional require inside `debug` (socket.io-client),
  // which only some installs have (the monorepo does, the public mirror does
  // not). Never bundled, so the file is the same from either.
  external: ['node-datachannel', 'supports-color'],
  sourcemap: true
});

// The Vault's database process (src/vault/db.ts forks it beside cli.js). Its
// engine, PGlite, is installed by the Vault part, never bundled.
await build({
  entryPoints: ['src/vault/dbChild.ts'],
  bundle: true,
  platform: 'node',
  target: 'node20',
  outfile: 'dist/vault-db.js',
  format: 'cjs',
  sourcemap: true
});

// The shared vault router's Prisma client (src/vault/vaultRouter.ts), generated
// from shared/vault-core/vault.prisma. Its runtime stays external: adding the
// Vault part installs @prisma/client into the engine folder and copies this
// file beside it (src/vault/engine.ts), so it resolves the runtime from there
// and cli.js never carries the client.
await build({
  entryPoints: ['../../shared/vault-core/generated/client.ts'],
  bundle: true,
  platform: 'node',
  target: 'node20',
  outfile: 'dist/vault-client.js',
  format: 'cjs',
  external: ['@prisma/client', '@prisma/client/*']
});

// esbuild names each bundled module by its path, and where a package sits
// under node_modules depends on the install: the monorepo nests a few (pngjs
// under qrcode, commander under apps/runner) that the public mirror hoists.
// Name them from the package down, so both installs write the same bytes
// (release-runner.yml compares them). Only names change: a comment line and
// the label of a CommonJS wrapper. The .map files are left alone: they are not
// shipped, and still name the paths of the install that built them.
for (const file of ['dist/cli.js', 'dist/vault-db.js']) {
  const js = readFileSync(file, 'utf-8');
  writeFileSync(file, js.replace(/^(\/\/ |  ")(?:[^\s"]*\/)?node_modules\//gm, '$1node_modules/'));
}

// Prepend shebang (esbuild banner + CJS source shebang caused duplicates, so we add it after)
const content = readFileSync('dist/cli.js', 'utf-8');
writeFileSync('dist/cli.js', '#!/usr/bin/env node\n' + content);
