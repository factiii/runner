import type { RunnerOneDriveState } from '../domains/electron';

// What a OneDrive sync is doing, in words people understand
// (.specs/oakbox-stores.md → Sync banner), for the banner Oakbox shows on
// every screen and for each synced folder's line. One shape for both stores:
// Runner Cloud's `vaultOneDrive` state and Cloud's import progress are each
// read into a `SyncView` here, and the lines are written from that.

export type SyncView =
  /** Nothing to show (or an unattended check that found nothing). */
  | { kind: 'idle' }
  | { kind: 'checking'; folder: string }
  | { kind: 'listing'; folder: string; found: number }
  | { kind: 'reading'; folder: string; done: number; total: number }
  /** The last run failed, or files in it could not be read. Stays until
   *  the person retries or it clears. */
  | {
      kind: 'failed';
      folder: string;
      folderId: string;
      error: string | null;
      unreadable: number;
    };

/** What a finished run did, for the done line. */
export type SyncSummary = {
  files: number;
  added: number;
  changed: number;
  removed: number;
  /** Cloud cannot tell new from changed: it counts both here instead. */
  updated?: number;
};

const n = (value: number) => value.toLocaleString('en-US');
const MINUTE_MS = 60_000;
/** "just now", "12m ago", "3h ago", "5d ago" (as crossPostActivity's
 *  updatedAgo, kept here so this file pulls in nothing else). */
const ago = (date: Date, now: Date): string => {
  const ms = now.getTime() - date.getTime();
  if (ms < MINUTE_MS) return 'just now';
  if (ms < 60 * MINUTE_MS) return `${Math.floor(ms / MINUTE_MS)}m ago`;
  if (ms < 24 * 60 * MINUTE_MS)
    return `${Math.floor(ms / (60 * MINUTE_MS))}h ago`;
  return `${Math.floor(ms / (24 * 60 * MINUTE_MS))}d ago`;
};
const plural = (count: number, one: string) =>
  `${n(count)} ${one}${count === 1 ? '' : 's'}`;

export const isBusy = (view: SyncView): boolean =>
  view.kind === 'checking' ||
  view.kind === 'listing' ||
  view.kind === 'reading';

/** The banner's line, and how far along it is (null: unknown). */
export const syncLine = (
  view: SyncView
): { text: string; fraction: number | null } | null => {
  switch (view.kind) {
    case 'idle':
      return null;
    case 'checking':
      return { text: `Checking ${view.folder} for changes…`, fraction: null };
    case 'listing':
      return {
        text: `Listing ${view.folder}: ${plural(view.found, 'file')} found`,
        fraction: null
      };
    case 'reading':
      return {
        text: `Reading ${view.folder}: ${n(view.done)} of ${plural(view.total, 'file')}`,
        fraction: view.total > 0 ? Math.min(1, view.done / view.total) : null
      };
    case 'failed':
      return {
        text: view.error
          ? `Syncing ${view.folder} failed: ${view.error}`
          : `${plural(view.unreadable, 'file')} in ${view.folder} couldn’t be read`,
        fraction: null
      };
  }
};

/** "OneDrive up to date · 8,915 files · just now", with what changed when
 *  something did: "· 3 new, 1 changed, 2 removed". */
export const syncDoneLine = (summary: SyncSummary): string => {
  const changes = [
    summary.added > 0 && `${n(summary.added)} new`,
    summary.changed > 0 && `${n(summary.changed)} changed`,
    (summary.updated ?? 0) > 0 && `${n(summary.updated ?? 0)} new or changed`,
    summary.removed > 0 && `${n(summary.removed)} removed`
  ].filter(Boolean);
  return [
    'OneDrive up to date',
    plural(summary.files, 'file'),
    'just now',
    ...(changes.length > 0 ? [changes.join(', ')] : [])
  ].join(' · ');
};

/** Runner Cloud's state as a view. A runner from before the banner sends no
 *  stage or counts: a running sync then reads as listing, and no folder as
 *  reading. A check of the change feed shows nothing until it finds work. */
export const runnerSyncView = (state: RunnerOneDriveState): SyncView => {
  const { sync } = state;
  if (sync && sync.stage !== 'checking') {
    return { kind: 'listing', folder: sync.folderName, found: sync.found };
  }
  const reading = state.folders.find((f) => (f.pending ?? 0) > 0);
  if (reading) {
    return {
      kind: 'reading',
      folder: reading.name,
      done: reading.files - (reading.pending ?? 0),
      total: reading.files
    };
  }
  const failed = state.folders.find(
    (f) => f.status === 'ERROR' || (f.failed ?? 0) > 0
  );
  if (failed) {
    return {
      kind: 'failed',
      folder: failed.name,
      folderId: failed.id,
      error: failed.status === 'ERROR' ? failed.error : null,
      unreadable: failed.failed ?? 0
    };
  }
  return { kind: 'idle' };
};

export const runnerSyncSummary = (state: RunnerOneDriveState): SyncSummary => ({
  files: state.folders.reduce((sum, f) => sum + f.files, 0),
  added: state.lastRun?.added ?? 0,
  changed: state.lastRun?.changed ?? 0,
  removed: state.lastRun?.removed ?? 0
});

/** Cloud's import progress (`onedriveEmbed.progress`), the fields the banner
 *  reads. */
export type CloudSyncProgress = {
  running: boolean;
  phase: 'counting' | 'embedding' | 'done';
  folderId: string | null;
  folderName: string | null;
  total: number;
  processed: number;
  embedded: number;
  attached: number;
  failed: number;
  removed: number;
  error: string | null;
  stopped: boolean;
};

export const cloudSyncView = (progress: CloudSyncProgress): SyncView => {
  const folder = progress.folderName ?? 'OneDrive';
  if (progress.running) {
    if (progress.phase === 'embedding') {
      return {
        kind: 'reading',
        folder,
        done: progress.processed,
        total: progress.total
      };
    }
    return progress.total > 0
      ? { kind: 'listing', folder, found: progress.total }
      : { kind: 'checking', folder };
  }
  if (
    !progress.stopped &&
    progress.folderId &&
    (progress.error || progress.failed > 0)
  ) {
    return {
      kind: 'failed',
      folder,
      folderId: progress.folderId,
      error: progress.error,
      unreadable: progress.failed
    };
  }
  return { kind: 'idle' };
};

export const cloudSyncSummary = (progress: CloudSyncProgress): SyncSummary => ({
  files: progress.total,
  added: 0,
  changed: 0,
  updated: progress.embedded + progress.attached,
  removed: progress.removed
});

/** A synced folder's line: "Up to date · 8,915 files · synced 2m ago",
 *  "Reading 3,120 of 8,915", "Not synced yet". */
export const folderStatusLine = (
  folder: {
    status: 'PENDING' | 'SYNCING' | 'SYNCED' | 'ERROR';
    error: string | null;
    files: number;
    lastSyncedAt?: string | Date | null;
    pending?: number;
    failed?: number;
  },
  now: Date = new Date()
): string => {
  const files = plural(folder.files, 'file');
  const unreadable =
    (folder.failed ?? 0) > 0
      ? ` · ${plural(folder.failed ?? 0, 'file')} couldn’t be read`
      : '';
  switch (folder.status) {
    case 'SYNCING':
      return `Syncing · ${files} so far`;
    case 'ERROR':
      return folder.error ? `Sync failed: ${folder.error}` : 'Sync failed';
    case 'PENDING':
      return 'Not synced yet';
    case 'SYNCED': {
      const pending = folder.pending ?? 0;
      if (pending > 0) {
        return `Reading ${n(folder.files - pending)} of ${files}${unreadable}`;
      }
      const when = folder.lastSyncedAt
        ? ` · synced ${ago(new Date(folder.lastSyncedAt), now)}`
        : '';
      return `Up to date · ${files}${when}${unreadable}`;
    }
  }
};
