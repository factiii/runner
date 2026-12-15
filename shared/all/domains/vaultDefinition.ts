// "Vault": one strict definition, worded the same in Oakbox and Factiii
// (.specs/vault.md "\"Vault\": one strict definition", Jon, 2026-11-11). The
// one copy both apps read: Oakbox's Account > Backend (the Vault default,
// DEFAULT_LOCATIONS) on web and phone, and Factiii's runner Vault part
// (VaultPartDetail) on web and phone. Nothing else in copy is called a Vault
// (rule 1): Factiii's servers are Factiii, the runner's other store is Runner
// Factiii, and the phone's 2FA store is the Authenticator.

import type { ExplainerCopy } from "./explainers";

/** What the Vault is, in the user's words: one short sentence per idea
 *  (Jon, 2026-12-05). Keep it in step with vault.md. */
export const VAULT_DEFINITION =
  "Your Vault is for truly private things, encrypted on your own computer. It is never shared, and leaves only to answer you. Only private AI on that computer (Ollama) reads it, never an AI service.";

/** The Factiii runner Vault panel's picture (VaultPartDetail, web and
 *  phone): a locked computer, a local AI chip reading it, a crossed-out
 *  cloud. The definition itself is its text alternative. */
export const VAULT_EXPLAINER: ExplainerCopy = {
  title: "Truly private, on your own computer",
  caption:
    "Encrypted and never shared; it leaves only to answer you. Only private AI there (Ollama) reads it, never an AI service.",
  label: VAULT_DEFINITION,
};

/** The one line under the Vault in the Runners page's Files tab, web and
 *  phone (.specs/runner-chat-files.md "Files on the Runners page"). */
export const VAULT_FILES_LINE =
  "Your Vault stays on this computer. Only private AI on this computer can read it.";

/** Backups of the runner's disk and the Vault (Jon, 2026-11-11; .specs/vault.md
 *  "Encryption and the Vault key" → Backups): the quiet line every Vault
 *  settings panel shows, web and phone, Oakbox and Factiii. Ciphertext only;
 *  the key is never in a backup. */
export const VAULT_BACKUP_NOTE =
  "Backups (Time Machine, a synced folder) may keep your Vault: they hold only its encrypted files, never your Vault key.";

/** This device's locked copy of the Vault's key file (Jon, 2026-12-13;
 *  .specs/vault.md "Recovery after a lost disk"): the line every Vault
 *  settings panel shows once this device keeps it. `device` is "phone" on
 *  the phone apps, "computer" on web and the desktop app. */
export const vaultKeyCopyNote = (device: 'phone' | 'computer') =>
  `A locked copy of your Vault key is kept on this ${device} so you can recover if your runner’s disk dies. It can’t be opened without your Vault key.`;

/** The nightly backups of the Vault and of Runner (.specs/oakbox-stores.md
 *  → Backups for the runner stores), the same words on every panel. A
 *  backup holds no key: the Vault's opens with the Vault key and the
 *  locked key copy the owner's phones and computers keep; Runner's anywhere
 *  with the key this device keeps. */
export const VAULT_SNAPSHOTS_NOTE =
  "An encrypted copy of your Vault every night, on this computer. It holds no key: on a new computer it opens with your Vault key and the locked copy of it kept on your phone or computer.";
export const RUNNER_CLOUD_SNAPSHOTS_NOTE =
  "An encrypted copy of Runner every night, in the folder you choose. It holds no key: keep Runner’s key on this device (and on paper) to restore it on a new computer.";
export const VAULT_SNAPSHOTS_SAME_DISK =
  "This folder is on the same disk as the store: it survives a mistake, not a dead disk.";
export const VAULT_SNAPSHOTS_UNLOCK_TO_RESTORE =
  "Unlock your Vault to restore a backup.";
export const VAULT_RESTORE_TITLE = "Restore this backup?";
/** A restore merges (Jon, 2026-11-24): it only adds. */
export const vaultRestoreBody = (when: string): string =>
  `Files and notes from ${when} that are not here now are added back. Nothing here now is changed or removed.`;

/** What a runner older than the merge restore does (it swaps the Vault, not
 *  merges): web and phone say the same. */
export const setAsideRestoreBody = (when: string) =>
  `Your Vault goes back to ${when}. What is in it now is set aside on this computer, not deleted. The Vault then locks and opens with your Vault key.`;

/** The key on paper (printRecoveryKey.ts): the Vault key at setup, and
 *  Runner's key beside its backups (Jon, 2026-11-24). */
export const vaultKeySheet = (runnerName: string, key: string) => ({
  title: `Vault key · ${runnerName}`,
  key,
  lines: [
    "This key opens your Vault on any of your devices. Keep this paper somewhere safe and private.",
    "Factiii cannot recover it. Without it the Vault, and its backups, cannot be opened.",
    "If this computer’s disk is lost, its backups open with this key and the locked copy kept on your phone or computer.",
  ],
});
export const runnerCloudKeySheet = (runnerName: string, key: string) => ({
  title: `Runner key · ${runnerName}`,
  key,
  lines: [
    "This key opens the backups of Runner on this runner. They hold no key of their own.",
    "To restore them on a new computer, choose their folder there and enter this key. Keep it private.",
  ],
});

/** "I forgot my Vault key" (.specs/vault.md "Erase a Vault whose key is
 *  lost"), the same words on every panel: what goes, what stays, and what
 *  an old backup is worth now. */
export const VAULT_ERASE_TITLE = "Erase your Vault and start over?";
export const vaultEraseBody = (runnerName: string): string =>
  `Without its Vault key nobody can open your Vault, Factiii included. Erasing deletes every file, note and chat in the Vault on ${runnerName}, and its key, for good. Runner and Factiii are not touched. Backups made with the old key stay unreadable. You can then encrypt a new, empty Vault.`;
export const VAULT_ERASE_LINK = "Forgot your Vault key?";
export const VAULT_ERASE_CONFIRM = "Erase my Vault";

/** The same line while the Vault is not encrypted yet: shown only at setup,
 *  so it also says plainly what the nightly backups need
 *  (.specs/oakbox-stores.md → Backups for the runner stores, "Limit"). */
export const VAULT_BACKUP_PLAIN_NOTE =
  "Not encrypted yet: keep it out of backups that leave this computer until you encrypt it. Once encrypted, its nightly backups open only with your Vault key and a locked copy of it that your phones and computers keep.";

/** The idle minutes a Vault settings panel offers, before the runner locks
 *  it (VAULT_LOCK_IDLE_MINUTES is the default): web and phone, Oakbox and
 *  Factiii. */
export const VAULT_IDLE_CHOICES = [5, 15, 30, 60, 240] as const;

const MINUTES_PER_HOUR = 60;

/** The choices with the saved value among them, shortest first. */
export const vaultIdleChoices = (current: number): number[] =>
  [...new Set<number>([...VAULT_IDLE_CHOICES, current])].sort((a, b) => a - b);

/** "15 minutes", "1 hour", "4 hours". */
export const vaultIdleLabel = (minutes: number): string => {
  if (minutes < MINUTES_PER_HOUR) return `${minutes} minutes`;
  const hours = minutes / MINUTES_PER_HOUR;
  return `${hours} hour${hours === 1 ? "" : "s"}`;
};
