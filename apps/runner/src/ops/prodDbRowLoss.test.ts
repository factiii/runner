import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

// scripts/prod-db.sh's row-count guard: the expect-row-loss marks of the
// pending migrations, read through its real `remote marks` (a fake ssh runs
// the remote script here, a fake docker runs the image's shell in a fixture
// migrations folder), then compare_counts. Nothing reaches a network.

const REPO = path.resolve(__dirname, '../../../..');
// The repo's scripts/ is not in the runner's public mirror (see prodSsh.test.ts).
const NO_SCRIPTS =
  !fs.existsSync(path.join(REPO, 'scripts/prod-db.sh')) && 'the repo scripts are not in the public mirror';

// `prisma migrate status` on a database with one migration left to apply.
const STATUS = `2 migrations found in prisma/migrations
Following migration have not yet been applied:
20990102000000_new

To apply migrations in development run prisma migrate dev.`;

let dir = '';

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prod-db-'));
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  const exe = (name: string, body: string) =>
    fs.writeFileSync(path.join(bin, name), `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 });
  exe('id', '[ "$1" = -un ] && { echo tester; exit 0; }; exec /usr/bin/id "$@"');
  exe('ssh', "sed '/^cd \\/home\\/ubuntu$/d' | bash -s");
  // docker run --rm <image> sh -c ... : the image's shell, in the fixture.
  exe('docker', '[ "$1" = run ] || exit 1; shift 3; cd "$FIXTURE" && exec "$@"');

  const migration = (name: string, sql: string) => {
    fs.mkdirSync(path.join(dir, 'prisma/migrations', name), { recursive: true });
    fs.writeFileSync(path.join(dir, 'prisma/migrations', name, 'migration.sql'), sql);
  };
  // Already applied, so its mark must not count.
  migration('20990101000000_old', '-- deploy: expect-row-loss SearchVector 100 old cleanup\nSELECT 1;\n');
  migration(
    '20990102000000_new',
    '-- deploy: expect-row-loss SearchVector 5 vectors of deleted posts\nDELETE FROM "SearchVector" WHERE false;\n'
  );
  fs.writeFileSync(path.join(dir, 'before'), 'Post|10\nSearchVector|100\nUser|7\n');
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function guard(after: string): { code: number; out: string } {
  fs.writeFileSync(path.join(dir, 'after'), after);
  const r = spawnSync(
    'bash',
    [
      '-c',
      'source scripts/prod-db.sh && m="$(pending_marks "$STATUS" img)" && compare_counts "$D/before" "$D/after" "$m"'
    ],
    {
      cwd: REPO,
      env: { PATH: `${dir}/bin:/usr/bin:/bin`, HOME: dir, FIXTURE: dir, D: dir, STATUS },
      encoding: 'utf8'
    }
  );
  return { code: r.status ?? -1, out: r.stdout + r.stderr };
}

describe('prod-db.sh expect-row-loss', { skip: NO_SCRIPTS }, () => {
  it('passes a listed loss up to its max, and prints why', () => {
    const r = guard('Post|10\nSearchVector|97\nUser|8\n');
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /SearchVector: 100 -> 97 \(expected: vectors of deleted posts\)/);
  });

  it('fails a listed loss over its max (an applied migration’s mark does not count)', () => {
    const r = guard('Post|10\nSearchVector|90\nUser|7\n');
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /SearchVector: 100 -> 90 \(more than the 5 expected\)/);
  });

  it('fails a loss in a table no mark lists', () => {
    const r = guard('Post|9\nSearchVector|100\nUser|7\n');
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /Post: 10 -> 9\n/);
  });
});
