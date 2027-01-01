import { formatBytes } from '../domains/oakbox';
import type { RunnerStore, VaultStore } from './vaultSearchMerge';

// Move to… (.specs/vault.md "The three places", "Store marks and Move to…"):
// one item from the store it is in to another, explicit and never
// automatic: copied there, then deleted where it was. A copy that does not
// land leaves the original where it was.
//
// - Vault ⇄ Runner: on the runner, in one call (`vaultMove`).
// - Runner → Factiii: the app pulls the file off the runner over the
//   direct link and adds it to Factiii as any added file goes (the storage
//   plan checked first, and again by the server), then deletes it on the
//   runner once Factiii holds the bytes.
// - Factiii → Runner or Vault: the app fetches the Factiii copy, sends it
//   to the runner over the direct link, then deletes it from Factiii.
// - Vault → Factiii is not offered: the Vault never leaves the runner (rule 3).
// - A file synced from OneDrive moves only to the Vault, and only when the
//   owner picks Move: the Vault gets a copy, Factiii lets go of its row, and
//   the item goes on its folder's skip list so the next sync leaves it alone
//   (`syncedMoveTargets`; the server's `deleteFile` with `forGood`). The
//   original stays in OneDrive. It can also be copied out ("Keep a copy
//   in…", `copyItem`), staying in Factiii too.
//
// The logic is here, the I/O is each app's (`MoveIO`), so web and phone move
// the same way.

/** Where an item can be moved to from `from`. Factiii → the runner only with a
 *  computer chosen; nothing from the Vault to Factiii. Runner mode offers
 *  Move to Factiii too: it only stops anything going there by itself, and a
 *  move is the person's own explicit choice (Jon, 2026-11-21). */
export function moveTargets(
  from: VaultStore,
  { runner }: { runner: boolean }
): VaultStore[] {
  switch (from) {
    case 'vault':
      return ['runner'];
    case 'runner':
      return ['vault', 'cloud'];
    case 'cloud':
      return runner ? ['runner', 'vault'] : [];
  }
}

/** Each target's button in the mark's sheet. */
export const MOVE_LABEL: Record<VaultStore, string> = {
  vault: 'Move to Vault',
  runner: 'Move to Runner',
  cloud: 'Move to Factiii'
};

/** Under a Move out of Factiii (Jon, 2026-11-29, accepting the 180 days):
 *  what is left of the file at Factiii, said before it moves. */
export const CLOUD_LEAVES_NOTE =
  'Removed from Factiii now. Our disaster backups let go of it within 7 days (the database) and 180 days (files).';

/** Under the buttons on a Vault item: why Factiii is not there. */
export const VAULT_STAYS_NOTE =
  'A Vault item never goes to Factiii. Move it to Runner first if you want it there.';

/** Under the buttons on a Runner item: what the Vault closes. Its replies,
 *  votes and reposts move with it between the runner's two stores. */
export const RUNNER_TO_VAULT_NOTE =
  'In the Vault only you can read it: anyone it is shared with loses it and its replies.';

/** Under the buttons where nothing can be moved. */
export const MOVE_NOT_YOURS = 'Only the person who added it can move it.';
export const MOVE_PUBLISHED =
  'This file is published. Take the post down to move it.';
export const MOVE_SYNCED =
  'This file is synced from your OneDrive, so it stays in Factiii.';
export const MOVE_SYNCED_TO_VAULT =
  'This file is synced from your OneDrive. Move to Vault takes it out of Factiii and the sync leaves it alone from then on; the original stays in your OneDrive.';
export const MOVE_SYNCED_RUNNER =
  'This file is synced from your OneDrive, so it stays in Runner.';
export const MOVE_NO_RUNNER =
  'Add your computer in Account > Backend to keep files in Runner or your Vault.';

/** After a move to Factiii in Runner mode, whose list shows only the
 *  computer's files. */
export const MOVED_TO_CLOUD_HIDDEN =
  'It shows in Organize when your default location is Factiii (Account > Backend).';

/** A runner file a post plays from: the post names it where it is, and a
 *  deleted post deletes it, so it stays put while the post exists. */
export const MOVE_ON_POST =
  'This recording is on a post, and moving it would break that post, so it stays here.';
export const MOVE_POST_CHECK_FAILED =
  'Could not check whether a post uses this file, so it stayed where it is. Try again.';

/** Why an item cannot move at all, when it cannot. */
export type MoveBlock = 'notYours' | 'published' | 'synced' | 'syncedRunner';

export const MOVE_BLOCK_NOTE: Record<MoveBlock, string> = {
  notYours: MOVE_NOT_YOURS,
  published: MOVE_PUBLISHED,
  synced: MOVE_SYNCED,
  syncedRunner: MOVE_SYNCED_RUNNER
};

/** A Factiii file that cannot move: another account's in a shared vault, one
 *  published (moving it would take a public post down), or one synced from
 *  OneDrive (the next sync would write it back). */
export function cloudMoveBlock(file: {
  addedBy: unknown;
  published?: boolean;
  uploadSource?: string | null;
}): MoveBlock | null {
  if (file.addedBy !== null && file.addedBy !== undefined) return 'notYours';
  if (file.published) return 'published';
  if (file.uploadSource && file.uploadSource !== 'S3') return 'synced';
  return null;
}

/** Where a file blocked from moving can still go when its owner picks Move:
 *  a Factiii file synced from OneDrive, to the Vault only, never by itself. */
export function syncedMoveTargets(
  block: MoveBlock | null | undefined,
  { runner }: { runner: boolean }
): VaultStore[] {
  return block === 'synced' && runner ? ['vault'] : [];
}

/** A runner file that cannot move: one on a runner shared with the reader,
 *  or one someone else added. Only the runner's owner moves (`vaultMove`).
 *  Nor one the runner synced from OneDrive (the runner keeps it too). */
export function runnerMoveBlock(hit: {
  mine?: boolean;
  oneDrive?: true;
  runner: { shared?: boolean };
}): MoveBlock | null {
  if (hit.runner.shared || hit.mine === false) return 'notYours';
  return hit.oneDrive ? 'syncedRunner' : null;
}

/** Where a file synced from OneDrive can be copied to, the original staying
 *  in the drive: from Factiii to the chosen computer's stores, from Runner
 *  Factiii to the Vault or Factiii. Nothing else is copied this way. */
export function copyTargets(
  block: MoveBlock | null | undefined,
  { runner }: { runner: boolean }
): VaultStore[] {
  if (block === 'synced') return runner ? ['runner', 'vault'] : [];
  return block === 'syncedRunner' ? ['vault', 'cloud'] : [];
}

/** Each target's button for a copy. */
export const COPY_LABEL: Record<VaultStore, string> = {
  vault: 'Keep a copy in Vault',
  runner: 'Keep a copy in Runner',
  cloud: 'Keep a copy on Factiii'
};

/** Factiii's answer before a move there: no room on the plan. */
export const cloudNoRoom = (bytes: number, leftBytes: number): string =>
  leftBytes <= 0
    ? 'Your Factiii storage is full. Upgrade your storage plan, or free some space, to move this to Factiii. Runner is free.'
    : `This needs ${formatBytes(bytes)} and your Factiii storage has ${formatBytes(leftBytes)} left. Upgrade your storage plan to move it, or keep it in Runner, which is free.`;

/** Room left in Factiii from the storage answer (`onedriveEmbed.storage`):
 *  what uploads are refused at, the plan plus its small overage. */
export const cloudLeftBytes = (storage: {
  usedBytes: number;
  ceilingBytes: number;
}): number => Math.max(0, storage.ceilingBytes - storage.usedBytes);

/** One item to move: its id where it is, its name (folders and all), its
 *  size when known, and the store it is in. */
export type MoveItem = {
  id: string;
  name: string;
  size: number | null;
  store: VaultStore;
};

/** The store on the runner an item is in, for the runner's own actions on
 *  it (download, delete): named, so a Runner item never waits on a
 *  locked Vault. None for a Factiii item. */
export const runnerStoreOf = (item: MoveItem): RunnerStore | undefined =>
  item.store === 'cloud' ? undefined : item.store;

/** The app's half of a move. Each copy resolves once the other side holds
 *  the bytes, and throws when it does not. */
export type MoveIO = {
  /** Between the runner's two stores, on the runner (`vaultMove`). */
  runnerMove: (
    ids: string[],
    to: RunnerStore
  ) => Promise<{
    moved: { from: string }[];
    failed: { uploadId: string; error: string }[];
  }>;
  /** The ids of this runner's files that a live post plays from. The whole
   *  list comes down and is matched here, so no Vault file's id is sent. */
  filesOnPosts: () => Promise<ReadonlySet<string>>;
  /** Bytes left in Factiii, or null when it cannot be told (the server
   *  still refuses at the ceiling). */
  cloudRoom: () => Promise<number | null>;
  copyToCloud: (item: MoveItem) => Promise<void>;
  copyToRunner: (item: MoveItem, to: RunnerStore) => Promise<void>;
  /** A runner file into the runner's other store, the original kept. */
  copyOnRunner: (item: MoveItem, to: RunnerStore) => Promise<void>;
  deleteFromRunner: (item: MoveItem) => Promise<void>;
  deleteFromCloud: (item: MoveItem) => Promise<void>;
};

export type MoveResult = {
  moved: string[];
  failed: { id: string; name: string; error: string }[];
};

const messageOf = (err: unknown) =>
  err instanceof Error ? err.message : String(err);

/** The original stayed because its copy landed but the delete did not. */
const copiedNotRemoved = (to: VaultStore, err: unknown): string =>
  `Copied to ${STORE_NAME[to]}, but the original could not be removed: ${messageOf(err)} Delete it yourself, or try again.`;

const STORE_NAME: Record<VaultStore, string> = {
  vault: 'your Vault',
  runner: 'Runner',
  cloud: 'Factiii'
};

/** Move each item to `to`, one at a time. What moved, and why any did not. */
export async function moveItems(
  items: MoveItem[],
  to: VaultStore,
  io: MoveIO,
  { runner }: { runner: boolean }
): Promise<MoveResult> {
  const result: MoveResult = { moved: [], failed: [] };
  const fail = (item: MoveItem, error: string) =>
    result.failed.push({ id: item.id, name: item.name, error });

  const allowed = items.filter((item) => {
    if (item.store === to) return false;
    if (moveTargets(item.store, { runner }).includes(to)) return true;
    fail(
      item,
      item.store === 'vault' && to === 'cloud'
        ? VAULT_STAYS_NOTE
        : `${MOVE_LABEL[to]} is not offered for this item.`
    );
    return false;
  });

  // A runner file a post plays from stays. Not known means not moved.
  let onPosts: ReadonlySet<string> | null = new Set();
  if (allowed.some((item) => item.store !== 'cloud')) {
    onPosts = await io.filesOnPosts().catch(() => null);
  }
  const movable = allowed.filter((item) => {
    if (item.store === 'cloud') return true;
    if (!onPosts) fail(item, MOVE_POST_CHECK_FAILED);
    else if (onPosts.has(item.id)) fail(item, MOVE_ON_POST);
    else return true;
    return false;
  });

  // On the runner: both stores are its own, so it moves them in one call.
  const onRunner = movable.filter(
    (item) => item.store !== 'cloud' && to !== 'cloud'
  );
  if (onRunner.length > 0) {
    try {
      const answer = await io.runnerMove(
        onRunner.map((item) => item.id),
        to as RunnerStore
      );
      const moved = new Set(answer.moved.map((m) => m.from));
      const why = new Map(answer.failed.map((f) => [f.uploadId, f.error]));
      for (const item of onRunner) {
        if (moved.has(item.id)) result.moved.push(item.id);
        else fail(item, why.get(item.id) ?? 'The runner did not move it.');
      }
    } catch (err) {
      for (const item of onRunner) fail(item, messageOf(err));
    }
  }

  // To Factiii: the plan is checked for the lot before anything is sent.
  const toCloud = movable.filter(
    (item) => to === 'cloud' && item.store !== 'cloud'
  );
  if (toCloud.length > 0) {
    const bytes = toCloud.reduce((sum, item) => sum + (item.size ?? 0), 0);
    const left = await io.cloudRoom().catch(() => null);
    if (left !== null && bytes > left) {
      for (const item of toCloud) fail(item, cloudNoRoom(bytes, left));
    } else {
      for (const item of toCloud) {
        try {
          await io.copyToCloud(item);
        } catch (err) {
          fail(item, messageOf(err));
          continue;
        }
        try {
          await io.deleteFromRunner(item);
          result.moved.push(item.id);
        } catch (err) {
          fail(item, copiedNotRemoved(to, err));
        }
      }
    }
  }

  // From Factiii to the runner.
  const fromCloud = movable.filter((item) => item.store === 'cloud');
  for (const item of fromCloud) {
    try {
      await io.copyToRunner(item, to as RunnerStore);
    } catch (err) {
      fail(item, messageOf(err));
      continue;
    }
    try {
      await io.deleteFromCloud(item);
      result.moved.push(item.id);
    } catch (err) {
      fail(item, copiedNotRemoved(to, err));
    }
  }
  return result;
}

/** One item of a batch (Organize's picks), with why it cannot move, if not. */
export type MovePick = { item: MoveItem; block: MoveBlock | null };

/** Several picked items to `to` in one go (.specs/oakbox-stores.md → Several
 *  at once): each blocked one stays with its reason, the rest go through
 *  `moveItems`, so a batch is checked and moved exactly as single moves are. */
export async function moveMany(
  picks: MovePick[],
  to: VaultStore,
  io: MoveIO,
  opts: { runner: boolean }
): Promise<MoveResult> {
  const goes = ({ block }: MovePick) =>
    !block || syncedMoveTargets(block, opts).includes(to);
  const result = await moveItems(
    picks.filter(goes).map((pick) => pick.item),
    to,
    io,
    opts
  );
  for (const { item, block } of picks) {
    if (block && !goes({ item, block })) {
      result.failed.push({
        id: item.id,
        name: item.name,
        error: MOVE_BLOCK_NOTE[block]
      });
    }
  }
  return result;
}

/** The toast's title after a batch that left some behind; its body is the
 *  first one's reason. */
export const movedSomeTitle = (result: MoveResult): string =>
  `Moved ${result.moved.length} of ${result.moved.length + result.failed.length}. ${result.failed.length} stayed where they were.`;

/** Keep a copy of a OneDrive-synced file in `to`; the original stays in the
 *  drive. Throws why not. */
export async function copyItem(
  item: MoveItem,
  to: VaultStore,
  io: MoveIO
): Promise<void> {
  if (item.store === 'cloud') {
    if (to === 'cloud') throw new Error('It is already in Factiii.');
    return io.copyToRunner(item, to);
  }
  if (to !== 'cloud') return io.copyOnRunner(item, to);
  const left = await io.cloudRoom().catch(() => null);
  if (left !== null && (item.size ?? 0) > left) {
    throw new Error(cloudNoRoom(item.size ?? 0, left));
  }
  return io.copyToCloud(item);
}

export const copySummary = (to: VaultStore): string =>
  `Copied to ${STORE_NAME[to]}. The original stays in your OneDrive.`;

/** One line for the toast after a move. */
export function moveSummary(result: MoveResult, to: VaultStore): string {
  if (result.failed.length === 0) {
    return result.moved.length === 1
      ? `Moved to ${STORE_NAME[to]}.`
      : `Moved ${result.moved.length} items to ${STORE_NAME[to]}.`;
  }
  return result.failed[0]!.error;
}

/** A Factiii upload job as the drop queue answers it
 *  (`onedriveEmbed.dropProgress.items`). */
type DropJob = { jobId: string; phase: string; uploadId?: string | null };

/** Whether Factiii holds the bytes of the job a move added: past the
 *  upload (queued, being read, done) or with its row made. A job not in the
 *  answer, or still uploading, or failed with no row, does not count, so the
 *  original stays. */
export const cloudHoldsJob = (
  items: readonly DropJob[],
  jobId: string
): boolean => {
  const job = items.find((item) => item.jobId === jobId);
  if (!job) return false;
  if (job.uploadId) return true;
  return job.phase !== 'uploading' && job.phase !== 'error';
};
