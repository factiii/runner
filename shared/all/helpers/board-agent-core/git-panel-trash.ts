import { randomBytes } from 'crypto';

import type { BareGitTrashEntry } from '../../domains/electron';
import type { ExecTarget } from './exec';
import { gitInDir } from './git';

// The git panel's trash (.specs/ide-git-panel.md "Trash"): what a discard
// throws away is first written here as a patch, so it can be put back. It
// lives in the worktree's own git dir (`.git/worktrees/<name>/factiii-trash`),
// which is never part of the working tree, is no other session's, and goes
// when the worktree is removed. One entry is `<id>.patch` and `<id>.json`.

/** How long a discard can be put back. */
export const TRASH_KEEP_MS = 14 * 24 * 60 * 60 * 1000;
/** The most entries kept; the oldest go first. */
export const TRASH_MAX = 50;
/** The most file names an entry lists (a "discard all" can be thousands). */
const TRASH_PATHS_SHOWN = 20;

const ID = /^\d{13}-[0-9a-f]{8}$/;

type Where = { target: ExecTarget; workdir: string };

async function trashDir({ target, workdir }: Where): Promise<string> {
  const dir = (
    await gitInDir(target, workdir, 'rev-parse', '--absolute-git-dir')
  ).trim();
  if (!dir.startsWith('/')) throw new Error('This folder has no git dir.');
  return `${dir}/factiii-trash`;
}

/** What the trash holds for this worktree, newest first. */
export async function listTrash(
  target: ExecTarget,
  workdir: string
): Promise<BareGitTrashEntry[]> {
  const dir = await trashDir({ target, workdir });
  // Each meta file is one line of JSON.
  const out = await target
    .run([
      'sh',
      '-c',
      'for f in "$1"/*.json; do [ -f "$f" ] && cat "$f" && echo; done; true',
      '_',
      dir
    ])
    .catch(() => '');
  const entries: BareGitTrashEntry[] = [];
  for (const line of out.split('\n')) {
    if (!line.trim()) continue;
    try {
      const raw = JSON.parse(line) as Partial<BareGitTrashEntry>;
      if (
        typeof raw.id === 'string' &&
        ID.test(raw.id) &&
        typeof raw.at === 'number' &&
        Array.isArray(raw.paths)
      ) {
        entries.push({
          id: raw.id,
          at: raw.at,
          paths: raw.paths.map(String),
          lines: raw.lines === true,
          ...(typeof raw.bytes === 'number' ? { bytes: raw.bytes } : {})
        });
      }
    } catch {
      // A half-written meta file: not an entry.
    }
  }
  return entries.sort((a, b) => b.at - a.at);
}

const remove = (target: ExecTarget, dir: string, ids: string[]) =>
  ids.length
    ? target.run([
        'rm',
        '-f',
        '--',
        ...ids.flatMap((id) => [`${dir}/${id}.patch`, `${dir}/${id}.json`])
      ])
    : Promise.resolve('');

/** Drop what is past its two weeks, and the oldest past TRASH_MAX. */
async function expire(where: Where, dir: string, now: number): Promise<void> {
  const entries = await listTrash(where.target, where.workdir);
  const gone = entries.filter(
    (entry, i) => i >= TRASH_MAX || now - entry.at > TRASH_KEEP_MS
  );
  await remove(
    where.target,
    dir,
    gone.map((entry) => entry.id)
  ).catch(() => {});
}

/** Write an entry: `fill` puts the patch at the path it is given. An empty
 *  patch (nothing differed) leaves no entry. Throws when it cannot be
 *  written, which is what stops the discard. */
async function save(
  where: Where,
  paths: string[],
  lines: boolean,
  fill: (patchFile: string) => Promise<unknown>,
  now: number
): Promise<void> {
  const { target } = where;
  const dir = await trashDir(where);
  await target.run(['mkdir', '-p', dir]);
  await expire(where, dir, now);
  const id = `${String(now).padStart(13, '0')}-${randomBytes(4).toString('hex')}`;
  const patchFile = `${dir}/${id}.patch`;
  await fill(patchFile);
  const bytes = Number(
    (await target.run(['sh', '-c', 'wc -c < "$1"', '_', patchFile])).trim()
  );
  if (!bytes) {
    await remove(target, dir, [id]);
    return;
  }
  const entry: BareGitTrashEntry = {
    id,
    at: now,
    paths: paths.slice(0, TRASH_PATHS_SHOWN),
    lines,
    bytes
  };
  await target.runWithStdin(
    ['sh', '-c', 'cat > "$1"', '_', `${dir}/${id}.json`],
    JSON.stringify(entry),
    'trash'
  );
}

/** The diff a whole-file discard keeps: `$1` the workdir, then the paths.
 *  The prefixes are spelled out against a diff.noprefix or
 *  diff.mnemonicPrefix of the user's, which `git apply` cannot read. */
const FILES_DIFF =
  'wd="$1"; shift; git --literal-pathspecs -C "$wd" diff --binary --no-color --no-ext-diff --no-textconv ' +
  '--src-prefix=a/ --dst-prefix=b/ HEAD -- "$@"';

/** How many bytes trashFiles would write for `paths`: the size the discard
 *  question warns about. It builds the same diff and counts it. */
export async function trashFilesSize(
  target: ExecTarget,
  workdir: string,
  paths: string[]
): Promise<number> {
  const out = await target.run([
    'sh',
    '-c',
    `(${FILES_DIFF}) | wc -c`,
    '_',
    workdir,
    ...paths
  ]);
  return Number(out.trim()) || 0;
}

/** Keep everything `paths` differ from HEAD by, staged and on disk, before a
 *  whole-file discard. Written by git straight to the file, so the bytes are
 *  git's own (a binary file, a file in another encoding). An untracked file
 *  must already be in the index as intent-to-add, or the diff leaves it out. */
export function trashFiles(
  target: ExecTarget,
  workdir: string,
  paths: string[],
  now = Date.now()
): Promise<void> {
  return save(
    { target, workdir },
    paths,
    false,
    (patchFile) =>
      target.run([
        'sh',
        '-c',
        `out="$1"; shift; (${FILES_DIFF}) > "$out"`,
        '_',
        patchFile,
        workdir,
        ...paths
      ]),
    now
  );
}

/** Keep the patch a line discard is about to apply in reverse. */
export function trashLines(
  target: ExecTarget,
  workdir: string,
  paths: string[],
  patch: string,
  now = Date.now()
): Promise<void> {
  return save(
    { target, workdir },
    paths,
    true,
    (patchFile) =>
      target.runWithStdin(
        ['sh', '-c', 'cat > "$1"', '_', patchFile],
        patch,
        'trash'
      ),
    now
  );
}

/** Put a discard back on disk and take it out of the trash. Nothing is staged.
 *  git applies all of it or none: when a file has changed since, the entry
 *  stays and the working tree is untouched. */
export async function restoreTrash(
  target: ExecTarget,
  workdir: string,
  id: string
): Promise<void> {
  if (!ID.test(id)) throw new Error('That is not a trash entry.');
  const entry = (await listTrash(target, workdir)).find((e) => e.id === id);
  if (!entry) throw new Error('That discard is no longer in the trash.');
  const dir = await trashDir({ target, workdir });
  try {
    await target.run([
      'git',
      '-C',
      workdir,
      'apply',
      // Never the user's apply.whitespace=fix: the lines go back as they were.
      '--whitespace=nowarn',
      // A line discard's patch came from the client, whose hunk counts are a
      // hint, as when it was applied.
      ...(entry.lines ? ['--recount'] : []),
      `${dir}/${id}.patch`
    ]);
  } catch {
    throw new Error(
      `${entry.paths[0] ?? 'A file'} has changed since the discard, so it cannot be put back as it was. Undo those changes first.`
    );
  }
  await remove(target, dir, [id]);
}
