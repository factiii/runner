// A folder view over a flat vault. Shared by both Oakbox front ends: the web
// client (apps/oakbox-web) and the phone app (apps/oakbox-mobile) read the list the same way.
//
// Oakbox stores no folders — the ontology is what files a document, and the
// server's `files` route answers one flat list. What it does store is the path
// a file came in under, as its name (apps/oakbox-web's `dropFiles.ts` → `named`),
// because two `statement.txt` from different folders have to stay apart.
//
// That makes the tree derivable rather than storable: split the names and you
// have the shape the person dropped. Nothing here talks to the server, and
// nothing here is persisted — this is a way of reading one list, which is why
// it is a pure function over the rows the list already has.

// Only the field the tree is built from, so this can be exercised without a
// vault row and stays usable if the row grows.
type Named = { name: string | null };

/** The empty file a new folder is made of (Files on the Runners page,
 *  .specs/runner-chat-files.md): it holds the folder's path, and the tree
 *  neither lists nor counts it. */
export const FOLDER_KEEP_FILE = '.keep';

type TreeEntry<T extends Named> =
  | { kind: 'folder'; name: string; files: number }
  | { kind: 'file'; name: string; file: T };

// A name into its segments, with empty ones dropped: `a//b` and `/a/b` are the
// same file as `a/b`, and a folder with no name is not a thing anyone can open.
const segmentsOf = (name: string | null): string[] =>
  (name ?? '').split('/').filter(Boolean);

/**
 * What sits directly inside `path`: the folders one level down, then the files
 * at this level.
 *
 * Folders come first and alphabetically — they are the structure, and a list
 * you navigate should not reorder itself as files arrive. Files keep the order
 * they were given, which is the server's newest-first.
 *
 * `files` counts everything beneath a folder, not just its immediate children:
 * the number worth showing on a closed folder is how much is in it.
 */
export const entriesAt = <T extends Named>(
  rows: T[],
  path: string[]
): TreeEntry<T>[] => {
  const folders = new Map<string, number>();
  const files: TreeEntry<T>[] = [];

  for (const row of rows) {
    const segments = segmentsOf(row.name);
    // Not under this path at all.
    if (segments.length <= path.length) {
      if (path.length > 0) continue;
    }
    if (!path.every((segment, i) => segments[i] === segment)) continue;

    const rest = segments.slice(path.length);
    if (rest.length === 0) continue;
    const keep = rest[rest.length - 1] === FOLDER_KEEP_FILE;
    if (rest.length === 1) {
      if (!keep) files.push({ kind: 'file', name: rest[0], file: row });
    } else {
      folders.set(rest[0], (folders.get(rest[0]) ?? 0) + (keep ? 0 : 1));
    }
  }

  return [
    ...[...folders.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(
        ([name, count]): TreeEntry<T> => ({
          kind: 'folder',
          name,
          files: count
        })
      ),
    ...files
  ];
};
