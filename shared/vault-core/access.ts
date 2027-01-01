import type {
  BoardAgentAction,
  RunnerAskEngine,
  RunnerStoreName
} from '@shared/all/domains/electron';
import {
  PUBLIC_VAULT_MEMBER,
  type VouchedScope
} from '@shared/all/helpers/board-agent-core/runner-access';

// Who may do what in the runner's stores (.specs/runner-vault.md "Sharing").
//
// The Vault is the owner's only, never shared (.specs/vault.md rule 2): no
// member reaches it, whoever let them in. Members the owner lets in reach
// Runner only.
//
// Runner's sharing has the same two halves as runner sharing. The
// server vouches who is on the link, and for a member whether they are in
// the owner's shared vault on Factiii (`scope.vault`). The runner keeps its
// own list of the members the owner let in (Runner's VaultShare table)
// and lets nobody in who is not on it. Either half alone gets a member
// nothing.
//
// Inside, the cloud vault's rules: everyone in reads every file; a file is
// added as the caller's own; delete reaches the caller's own files only;
// only the owner changes who is in.
//
// Ask with the runner's own model (.specs/runner-vault-ask.md "Ask with a runner's
// model"): anyone in may ask with its Ollama models. Claude and Codex run on
// the owner's own sign-in, and what they read leaves the machine, so only the
// owner asks with them; a member is refused here, whatever the app shows.
//
// Which store an AI may read (.specs/runner-vault.md "Two stores", decided
// 2026-11-08): the Vault is read by Local AI (Ollama) only;
// Claude and Codex read Runner, never the Vault. Ask, Categorize and
// the turn's MCP server all check `storeEngineAllowed` on the runner.

// A public profile board (.specs/profile-board.md "Public profile board"):
// anyone the server vouches `vaultPublic` for, while Runner's list holds
// `PUBLIC_VAULT_MEMBER`, is a `reader`: they list, search and download the
// owner's own files, and nothing else.
//
// A member of a board the runner is on (.specs/runner-vault.md "Sharing",
// Jon 2026-12-30) is `board`: they list, search and download what the rule
// in postAccess.ts lets them read (the owner's public files and the ones
// carrying a factiii shared with them), and nothing else.
export type VaultRole = 'owner' | 'member' | 'reader' | 'board';

/** Who the channel behind `scope` is in `store`: the owner, a member both
 *  halves let in (Runner only), a reader of a public board, or nobody.
 *  The Vault is never shared, so there a member is nobody, whatever list is
 *  passed. */
export function vaultRole(
  scope: VouchedScope,
  members: ReadonlySet<string>,
  store: RunnerStoreName = 'runner'
): VaultRole | null {
  if (scope.role === 'owner') return 'owner';
  if (store === 'vault') return null;
  if (scope.vault === true && members.has(scope.userId)) return 'member';
  if (scope.vaultPublic === true && members.has(PUBLIC_VAULT_MEMBER)) return 'reader';
  // The daemon kept only the boards this runner is on (daemon.ts
  // `toChannelScope`), so one left is both halves.
  return (scope.boardIds?.length ?? 0) > 0 ? 'board' : null;
}

/** All a reader of a public board does: read the owner's files. A board
 *  member does the same over the files they may read. */
const READER_ACTIONS: ReadonlySet<BoardAgentAction> = new Set<BoardAgentAction>([
  'vaultFiles',
  'vaultSearch',
  'vaultDownload',
  'vaultRead',
  // A file's timed lines, of a file they may read.
  'vaultTranscriptCues',
  // The names of the runner's own factiiis on files they may read; the
  // store refuses them every other call of it (runnerFactiiis.ts).
  'vaultFactiii',
  // The post of a file they may read and its thread: whoever reads a post
  // may reply under it and vote on it (postAccess.ts `mayAnswerPost`).
  'vaultPost'
]);

/** Categorize on the runner (categorize.ts): it runs on the owner's machine
 *  and, with Claude or Codex, their sign-in, and it tags every file. */
const CATEGORIZE_ACTIONS: ReadonlySet<BoardAgentAction> = new Set<BoardAgentAction>([
  'vaultCategorizeStatus',
  'vaultCategorizeStart',
  'vaultCategorizeCancel'
]);

/** A file's page and the notes kept from Ask (posts.ts): the owner's own
 *  reading of their Vault. */
const READING_ACTIONS: ReadonlySet<BoardAgentAction> = new Set<BoardAgentAction>([
  'vaultFilePost',
  'vaultNotes',
  'vaultNoteDelete'
]);

/** The owner's viewing history and its Findings, from their own devices
 *  (engagement.ts): nobody let into the Vault reads or adds to it. */
const ENGAGEMENT_ACTIONS: ReadonlySet<BoardAgentAction> = new Set<BoardAgentAction>([
  'engagementPush',
  'engagementQuery'
]);

export function vaultActionAllowed(role: VaultRole, action: BoardAgentAction): boolean {
  if (role === 'owner') return true;
  if (role === 'reader' || role === 'board') return READER_ACTIONS.has(action);
  return (
    action !== 'vaultShareSet' &&
    action !== 'vaultFactiiiShares' &&
    action !== 'vaultPublicSet' &&
    action !== 'vaultOneDrive' &&
    action !== 'vaultRename' &&
    action !== 'vaultAskChange' &&
    action !== 'vaultAudit' &&
    !CATEGORIZE_ACTIONS.has(action) &&
    !READING_ACTIONS.has(action) &&
    !ENGAGEMENT_ACTIONS.has(action)
  );
}

/** Why a member was refused `action`. */
export const vaultOwnerOnly = (action: BoardAgentAction): string => {
  // A member may do it, so only a reader was refused.
  if (vaultActionAllowed('member', action)) return READER_ONLY;
  if (CATEGORIZE_ACTIONS.has(action)) return CATEGORIZE_OWNER_ONLY;
  if (READING_ACTIONS.has(action)) return READING_OWNER_ONLY;
  if (ENGAGEMENT_ACTIONS.has(action)) return ENGAGEMENT_OWNER_ONLY;
  if (action === 'vaultOneDrive') return ONEDRIVE_OWNER_ONLY;
  if (action === 'vaultRename') return RENAME_OWNER_ONLY;
  if (action === 'vaultAskChange') return CHANGE_OWNER_ONLY;
  if (action === 'vaultAudit') return AUDIT_OWNER_ONLY;
  return VAULT_OWNER_ONLY;
};

export const VAULT_REFUSAL =
  'This Runner is not shared with you. Its owner lets people in from their runner.';
/** A member at the Vault (.specs/vault.md rule 2): the words live in shared
 *  validators, so the app matches the string the runner throws. */
export { VAULT_NEVER_SHARED } from '@shared/all/validators';
/** A reader of a public board asking for more than reading. */
const READER_ONLY = 'This Runner is public to read only.';
const VAULT_OWNER_ONLY = 'Only the owner of this runner can change who opens its Runner.';
const ONEDRIVE_OWNER_ONLY = 'Only the owner of this runner connects its OneDrive.';
/** Files on the Runners page (.specs/runner-chat-files.md): only the owner
 *  changes files. */
const RENAME_OWNER_ONLY = 'Only the owner of this runner renames and moves its files.';
/** A folder chat's changes outside Drafts wait for the owner's yes, and a
 *  store's audit log is the owner's to read and clear. */
export const CHANGE_OWNER_ONLY = 'Only the owner of this runner approves changes to its files.';
const AUDIT_OWNER_ONLY = 'Only the owner of this runner reads and clears its audit log.';
const CATEGORIZE_OWNER_ONLY = 'Only the owner of this runner categorizes its files.';
const ENGAGEMENT_OWNER_ONLY = 'Only the owner of this runner keeps their viewing history on it.';
const READING_OWNER_ONLY =
  'Only the owner of this runner opens its files’ pages and keeps notes on it.';

/** May `role` ask with `engine`? Ollama for anyone in; Claude and Codex for
 *  the owner. */
export const askEngineAllowed = (role: VaultRole, engine: RunnerAskEngine): boolean =>
  engine === 'ollama' || role === 'owner';

/** May `engine` read `store`? Ollama reads either; Claude and Codex only
 *  Runner. */
export const storeEngineAllowed = (store: RunnerStoreName, engine: RunnerAskEngine): boolean =>
  engine === 'ollama' || store === 'runner';

/** The refusal's words live in shared validators, so the app matches the
 *  same string the runner throws (`isVaultOllamaOnly`). */
export { VAULT_OLLAMA_ONLY } from '@shared/all/validators';

export { NO_RUNNER_STORAGE } from '@shared/all/validators';

export const ASK_CLI_OWNER_ONLY =
  'Claude and Codex on this runner run on its owner’s sign-in, so only the owner asks with them. Pick one of its Local AI models.';

/** Whose files a read sees: the owner's and every member's (the Vault's
 *  list is always empty: the owner's alone). */
export function vaultReaders(ownerId: string, members: ReadonlySet<string>): number[] {
  return [ownerId, ...members].map(Number).filter(Number.isSafeInteger);
}

/** The rows the caller may delete (their own), and how many were kept. */
export function deletableRows<T extends { userId: number }>(
  rows: readonly T[],
  callerId: string
): { mine: T[]; kept: number } {
  const mine = rows.filter((row) => String(row.userId) === callerId);
  return { mine, kept: rows.length - mine.length };
}
