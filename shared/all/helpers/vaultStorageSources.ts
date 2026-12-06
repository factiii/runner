import { CLOUD_STORAGE_LABEL } from '../domains/oakbox';

// Account's Storage section, one copy of the words for both Oakbox clients
// (.specs/file-vault.md → Primary storage): the OneDrive connection, the
// synced folders, and which of them new files go to.

export const STORAGE_SOURCES_NOTE =
  'Connect OneDrive to bring its folders into Oakbox. Files stay in your drive; Oakbox reads them so you can search and ask about them.';

export const PRIMARY_STORAGE_NOTE =
  'The same file in Oakbox and OneDrive is kept once, here.';

/** The row for R2, which needs no connection: Factiii Storage, as every app
 *  names it. */
export const OAKBOX_STORAGE_LABEL = CLOUD_STORAGE_LABEL;

/** Under a primary OneDrive folder: where in it new files land. The root
 *  `Oakbox` folder (OneDrive picked with no folder) takes them directly. */
export const primaryFolderNote = (folder: string, subfolder: string): string =>
  folder.toLowerCase() === subfolder.toLowerCase()
    ? `New files go to ${folder} in your OneDrive.`
    : `New files go to ${folder}/${subfolder} in your OneDrive.`;

/** The OneDrive row under "New files go to", before it is picked. */
export const ONEDRIVE_PRIMARY_NOTE = 'Into an Oakbox folder in your OneDrive.';

/** The heading over Factiii Storage / OneDrive choice. */
export const PRIMARY_STORAGE_TITLE = 'New files go to';

export const UNSYNC_PROMPT = {
  title: 'Remove this folder?',
  body: 'Its files leave Oakbox, with what Oakbox read from them. Nothing is deleted from your OneDrive, and syncing it again brings them back.',
  confirmLabel: 'Remove'
};

/** A synced folder's status line (oneDriveSyncStatus.ts). */
export { folderStatusLine } from './oneDriveSyncStatus';

/** Shown when OneDrive's sign-in has run out and cannot renew itself
 *  (`onedriveEmbed.status` → `needsReconnect`): syncing has stopped. */
export const ONEDRIVE_RECONNECT_NOTE =
  'OneDrive needs you to sign in again. Nothing new is brought in from it until you do.';
export const ONEDRIVE_RECONNECT_LABEL = 'Sign in again';

/** Account › Backend's OneDrive card inside Factiii: what it connects to. */
export const ONEDRIVE_BACKEND_NOTE =
  'Brings OneDrive folders into Factiii to search and ask about. Files stay in your drive; the text Oakbox reads from them is kept on our servers. Runner and the Vault do not use this connection.';

/** The same card in Runner mode, where Oakbox reads nothing from Factiii. */
export const ONEDRIVE_RUNNER_NOTE =
  'This connection brings files into Factiii, which Runner mode does not read. Choose Factiii above to connect or manage it. A OneDrive already connected stays connected. To bring OneDrive into Runner, connect it under your computer above.';

/** OneDrive on the person's own runner (.specs/runner-vault.md "OneDrive on
 *  the runner"): the card under the chosen computer. */
export const RUNNER_ONEDRIVE_TITLE = 'OneDrive in Runner';
export const RUNNER_ONEDRIVE_NOTE =
  'Brings OneDrive folders into Runner on this computer. It uses the OneDrive you connect on your account, and can only read your drive. Files stay in OneDrive; what is read from them stays on this computer.';
/** A folder inside one already synced (.specs/oakbox-stores.md → Nested
 *  folders): its files are kept with the outer one, so it is not synced on
 *  its own. The picker says so; the sync refuses it with the same words. */
export const syncedThrough = (outer: string): string =>
  `Synced through ${outer}`;
/** The whole drive, synced as one folder ("Sync all of OneDrive"). The
 *  apps know that row by this name: nothing is left to add beside it. */
export const ONEDRIVE_ROOT_NAME = 'All of OneDrive';
export const ONEDRIVE_SYNC_ALL_LABEL = 'Sync all of OneDrive';
export const oneDriveInsideSynced = (outer: string): string =>
  `This folder is inside ${outer}, which is already synced, so its files are kept up to date with ${outer}.`;
export const RUNNER_UNSYNC_PROMPT = {
  title: 'Remove this folder?',
  body: 'Its files leave Runner, with what was read from them. Nothing is deleted from your OneDrive, and syncing it again brings them back.',
  confirmLabel: 'Remove'
};

export const ONEDRIVE_STATUS_FAILED = 'Could not check OneDrive.';
