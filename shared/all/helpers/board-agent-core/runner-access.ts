import {
  type BoardAgentAction,
  LEGACY_RUNNER_ACCESS_LEVELS,
  RUNNER_ACCESS_LEVELS,
  type RunnerAccessLevel,
  type RunnerGrants
} from '../../domains/electron';

// What a data channel may do on this runner (.specs/runner-member-access.md).
// The daemon asks here for every message; the rule lives in
// shared code so it can be tested without a peer connection.
//
// The owner gives each board member one level, per board. Each level
// includes the ones before it:
//
// - none: nothing. This is every member until the owner says otherwise.
// - jobs: list and call jobs, read their job logs, answer or lock the secrets
//   gate and submit an encrypted secret update - over the data channel and
//   through the server (CLI, app) - and the iOS Simulator's picture and
//   input. No shell.
// - shell: also terminals, card AI sessions and file writes. A terminal or a
//   card AI session is a shell as the runner user, and inside an unlock
//   window that user can reach the process holding the key.
//
// Until 2026-11 there were four levels (API, Terminals, Screens beside None)
// and a per-member Dangerous jobs permission. An old level reads as its new
// one (LEGACY_RUNNER_ACCESS_LEVELS) and the old permission is dropped: a job
// that jobs.json marks `dangerous` runs at once from Shell up (a shell can
// read the job's keys anyway), and a member at Jobs waits for the runner
// owner to approve that one call (owner-approval.ts).
//
// The levels live on the runner (access.json) and are enforced here, in the
// runner, because the data channel reaches the runner directly; the UI hiding
// a button proves nothing. The server only says who is connecting and which
// boards they belong to, so nothing it sends can raise a level.

/** What a channel has on one board: the owner, or a member's level there. */
export type ChannelLevel = 'owner' | RunnerAccessLevel;

/** A level off the wire or off disk, with an old level read as its new one
 *  (api -> jobs, terminals and screens -> shell). Null for anything else. */
export function parseKnownAccessLevel(raw: unknown): RunnerAccessLevel | null {
  const level = RUNNER_ACCESS_LEVELS.find((l) => l === raw);
  if (level) return level;
  // hasOwn: a level called "constructor" is not a key of the map.
  return typeof raw === 'string' &&
    Object.hasOwn(LEGACY_RUNNER_ACCESS_LEVELS, raw)
    ? LEGACY_RUNNER_ACCESS_LEVELS[raw]
    : null;
}

/** A level off the wire or off disk. Anything that is not a level is none. */
export function parseAccessLevel(raw: unknown): RunnerAccessLevel {
  return parseKnownAccessLevel(raw) ?? 'none';
}

const isRecord = (raw: unknown): raw is Record<string, unknown> =>
  typeof raw === 'object' && raw !== null && !Array.isArray(raw);

/**
 * Parse a stored `access.json`, or the grants a runner reports. The only
 * shape that grants anything is `{ grants: { <board>: { <userId>: level } } }`.
 * Everything else reads as no grants, never as an error and never as access:
 * the two switches an older runner stored (`{ apiAccess, shareTerminals }`),
 * a level this build does not know, a user id that is empty. A level from
 * before the three (api, terminals, screens) reads as its new one, and the
 * old `dangerous` lists beside the grants are not read.
 */
export function parseRunnerGrants(raw: unknown): RunnerGrants {
  if (!isRecord(raw) || !isRecord(raw.grants)) return {};
  const boards: [string, Record<string, RunnerAccessLevel>][] = [];
  for (const [spaceSlug, users] of Object.entries(raw.grants)) {
    if (spaceSlug === '' || !isRecord(users)) continue;
    const levels: [string, RunnerAccessLevel][] = [];
    for (const [userId, level] of Object.entries(users)) {
      const parsed = parseAccessLevel(level);
      if (userId !== '' && parsed !== 'none') levels.push([userId, parsed]);
    }
    // fromEntries defines own properties, so a board or a user called
    // "__proto__" is a key like any other.
    if (levels.length > 0) boards.push([spaceSlug, Object.fromEntries(levels)]);
  }
  return Object.fromEntries(boards);
}

/** The runner's half of a public profile board (.specs/profile-board.md
 *  "Public profile board"): Runner's share list holds this id, which no
 *  account has, when the owner let the public read it. The server's half is
 *  the board's public switch; either alone opens nothing. */
export const PUBLIC_VAULT_MEMBER = '0';

/** The accounts a runner reports as let into its Vault, off
 *  `runner:access-state` (`{ grants, vault: [userId] }`). Anything malformed is
 *  nobody, as with the grants; a runner from before the Vault sends none. */
export function parseRunnerVaultMembers(raw: unknown): string[] {
  if (!isRecord(raw) || !Array.isArray(raw.vault)) return [];
  return [
    ...new Set(
      raw.vault.filter(
        (id): id is string => typeof id === 'string' && /^\d{1,12}$/.test(id)
      )
    )
  ];
}

/** Board ids off the wire: whole positive numbers, anything else dropped. */
export function parseBoardIds(raw: unknown): number[] {
  if (!Array.isArray(raw)) return [];
  return [
    ...new Set(
      raw.filter(
        (id): id is number => Number.isSafeInteger(id) && (id as number) > 0
      )
    )
  ];
}

/** The boards a runner says it is on and shares something with, off
 *  `runner:access-state` (`boards`). A runner from before sends none. */
export const parseRunnerBoards = (raw: unknown): number[] =>
  isRecord(raw) ? parseBoardIds(raw.boards) : [];

/** The level the owner gave `userId` on `spaceSlug`. None when the board or
 *  the user is not listed, and for a user with no id. */
export function grantedLevel(
  grants: RunnerGrants,
  spaceSlug: string,
  userId: string
): RunnerAccessLevel {
  if (!userId || !spaceSlug || !Object.hasOwn(grants, spaceSlug)) return 'none';
  const users = grants[spaceSlug];
  return Object.hasOwn(users, userId)
    ? parseAccessLevel(users[userId])
    : 'none';
}

/** The boards on which the owner gave `userId` a level, by the grants alone.
 *  Whether the user still belongs to each board is the server's to check. */
export function boardsGrantedTo(
  grants: RunnerGrants,
  userId: string
): string[] {
  return Object.keys(grants).filter(
    (spaceSlug) => grantedLevel(grants, spaceSlug, userId) !== 'none'
  );
}

/** `grants` with one member moved on one board. None removes the entry. */
export function withGrant(
  grants: RunnerGrants,
  spaceSlug: string,
  userId: string,
  level: RunnerAccessLevel
): RunnerGrants {
  const users = Object.entries(
    Object.hasOwn(grants, spaceSlug) ? grants[spaceSlug] : {}
  ).filter(([id]) => id !== userId);
  if (level !== 'none') users.push([userId, level]);
  const boards = Object.entries(grants).filter(([slug]) => slug !== spaceSlug);
  if (users.length > 0) boards.push([spaceSlug, Object.fromEntries(users)]);
  return Object.fromEntries(boards);
}

/** Whether `level` reaches `needed`. An unknown level reaches nothing. */
export function levelAtLeast(
  level: ChannelLevel,
  needed: RunnerAccessLevel
): boolean {
  if (level === 'owner') return true;
  const have = RUNNER_ACCESS_LEVELS.indexOf(level);
  return have >= 0 && have >= RUNNER_ACCESS_LEVELS.indexOf(needed);
}

/** Reads of the board, open from the Jobs level up. None of these returns a
 *  credential (getConfig reports only whether each connection exists). */
const MEMBER_READ_ACTIONS: ReadonlySet<BoardAgentAction> =
  new Set<BoardAgentAction>([
    'getConfig',
    'boardSession',
    'boardSessions',
    'cardSessions',
    'cardSession',
    'setupStatus',
    'environmentStatus',
    'deployStatus',
    'deployRunState',
    'deploySecretsStatus'
  ]);

/** Jobs and the encrypted secret inbox: the Jobs level. */
const MEMBER_API_ACTIONS: ReadonlySet<BoardAgentAction> =
  new Set<BoardAgentAction>([
    // Jobs: by name, never a command.
    'jobsList',
    'jobsCall',
    'jobStatus',
    // A member's own calls only: the engine filters jobsActive and checks
    // jobCancel against who started the call.
    'jobsActive',
    'jobCancel',
    // Encrypted updates: listing shows names only, approving needs the password.
    'secretsInboxList',
    'secretsInboxAnswer'
  ]);

/** The secrets gate. Answering needs the password, and locking only takes
 *  access away. A job opens the gate, so the Jobs level allows it. */
const MEMBER_GATE_ACTIONS: ReadonlySet<BoardAgentAction> =
  new Set<BoardAgentAction>([
    'secretsAuthState',
    'secretsAuthAnswer',
    'secretsLock'
  ]);

/** The simulator: the Jobs level too. It is a picture and touches, not a
 *  shell (it once needed a level of its own, Screens). */
const SCREEN_ACTIONS: ReadonlySet<BoardAgentAction> = new Set<BoardAgentAction>(
  [
    'simulatorList',
    'simulatorStatus',
    'simulatorAttach',
    'simulatorDetach',
    'simulatorInput',
    // Booting or adding a simulator is the same machine's devices, not a shell.
    'simulatorBoot',
    'simulatorCatalog',
    'simulatorCreate',
    // A tab of the board's QA Chrome: the same picture-and-touches level
    // (.specs/browser-panel.md).
    'browserList',
    'browserAttach',
    'browserDetach',
    'browserInput'
  ]
);

/** Owner-only on every runner, whatever the level: each one reaches past a
 *  board - the audit log names every member, the levels decide what members
 *  may do, and the password guards every space's key. */
export const OWNER_ONLY_ACTIONS: ReadonlySet<BoardAgentAction> =
  new Set<BoardAgentAction>([
    'auditRead',
    'auditClear',
    // The desktop app's own sessions for the server's relay. A runner's
    // engine refuses both: its sessions cross only over its own socket.
    'localRelaySessions',
    'localSessionOp',
    // The machine's sleep: runner-wide, so the owner's (daemon.ts).
    'keepAwakeSet',
    // A Server tab setting of the machine (Tailscale up/down): runner-wide,
    // so the owner's (daemon.ts). An id and a boolean; the relay may carry it.
    'readinessSet',
    // The runner's own automatic update (Software > Update automatically):
    // runner-wide, so the owner's (daemon.ts). A switch and the last
    // outcome's version numbers; the relay may carry both.
    'autoUpdateGet',
    'autoUpdateSet',
    'runnerAccessSet',
    // A member's dangerous job call waits on the runner owner, and only the
    // owner sees or answers it (owner-approval.ts). The engine checks the
    // actor's id against the owner's too. The relay may carry both: neither
    // holds a password or a value.
    'dangerousApprovalState',
    'dangerousApprovalAnswer',
    // What needs the owner on this runner (the attention badge). Owner only:
    // it names missing keys. The relay may carry it: it returns names and
    // booleans, never a password or a value.
    'attention',
    // The runner's always-on service is the machine's, not a board's: it
    // writes a login item for the runner user. Names and booleans; the relay
    // may carry it.
    'serviceStatus',
    'serviceInstall',
    'serviceRemove',
    // The runner's parts install and remove software on the machine, for
    // every board at once. Names and booleans; the relay may carry them.
    'partsList',
    'partsAct',
    // Who is linked to the runner, terminals other people started, the
    // machine's services and public links (.specs/runner-window.md "Remote
    // connections"): it names every member and board, so the owner's alone,
    // runner-wide. Names, ports and counts; the relay may carry it.
    'runnerConnections',
    // A service's, the embedder's or a terminal tab's last lines. Raw output
    // can hold a secret, but a terminal's output already rides the relay
    // (rawUseAllowed, and the refusal's own "terminals still work here"),
    // and the owner could print the same log in one, so the relay may carry
    // it too.
    'runnerLogs',
    // An extra of the environment (redis, OrbStack, …): software on the
    // machine, like a part. A password it needs travels by setupAuthorize.
    'environmentInstall',
    // A board's repos beside its main one (.specs/multi-repo-boards.md):
    // they use the owner's GitHub account and a remove deletes branches.
    'repoAdd',
    'repoRemove',
    // Free up space deletes what the runner made on the machine. A dry run
    // lists names and sizes; a run is refused on the relay
    // (relaySecretsRefusal).
    'machineCleanup',
    // Nuke erases the whole runner (nuke.ts): the owner's alone, by id too
    // (runnerNuke.ts nukeRefusal), and never on the relay.
    'runnerNuke',
    // Move to a new runner: every board's secrets and the machine's servers
    // (migrate.ts). The owner's alone, never on the relay.
    'runnerMigrateExport',
    'runnerMigrateImport',
    'runnerMigrateServers',
    'opsRemoveOldCopy',
    'secretsChangePassword',
    // The unattended tier (.specs/runner-secrets-unattended.md): what is
    // in it and which jobs run on it with nobody there is the owner's
    // alone. The three that give something carry the board password and
    // never ride the relay (RELAY_REFUSED_ACTIONS, relaySecretsRefusal); the
    // read and the revoke carry names only, and the relay may carry them.
    'unattendedState',
    'unattendedSet',
    'secretTierSet',
    'unattendedJobAllow',
    'unattendedJobRevoke',
    'secretsExportBackup',
    'secretsOpenBackup',
    'secretsImportBackupPlan',
    'secretsImportBackupApply',
    'deploySecretsSetFile',
    'deploySecretsUnsetFile',
    'secretFileEnvKeys',
    'secretFileEnvSet',
    'secretFileEnvUnset',
    // The owner's phone vault, held runner-wide (.specs/authenticator.md "Runner backup").
    // It belongs to no board, so no board's members may write, list, read or
    // delete one, whatever their level. The relay may carry it: it is the same
    // package the cloud backup already uploads (ciphertext plus the
    // passphrase-wrapped key), and the passphrase never travels with it.
    'vaultBackupWrite',
    'vaultBackupList',
    'vaultBackupReadChunk',
    'vaultBackupDelete',
    // Who is let into Runner is the owner's to choose; the Vault is
    // never shared (shared/vault-core/access.ts).
    'vaultShareSet',
    // What a board member reads in Runner is the owner's to choose too: the
    // factiiis they shared and the files they made public
    // (shared/vault-core/postAccess.ts).
    'vaultFactiiiShares',
    'vaultPublicSet',
    // Oakbox > Account > Backend's models (LOCAL_AI_ACTIONS): answered before
    // any board, owner only there too.
    'localAiList',
    'localAiAct',
    'localAiSearch',
    // Factiii's AI features on the runner (RUNNER_AI_ACTIONS): the owner's
    // CLIs and models, and their subscription, answer it.
    'aiPrompt',
    'aiPromptInfo',
    // Whether the runner's Claude and Codex are signed in, for Oakbox's
    // sign-ins with no board (RUNNER_SIGNIN_ACTIONS). Only ever runner-wide.
    'cliSignins',
    // The runner's Git connections (Status > Git): its owner's GitHub
    // accounts, which every board picks from. Runner-wide. A list carries no
    // token; a pasted one is refused on the relay (relaySecretsRefusal).
    'gitConnections',
    'gitConnectionAct',
    // Categorize on the runner (STORE_ACTIONS): its run spends the owner's
    // machine and, with Claude or Codex, their sign-in. The Vault refuses a
    // member too (shared/vault-core/access.ts).
    'vaultCategorizeStatus',
    'vaultCategorizeStart',
    'vaultCategorizeCancel',
    // A runner file's page and the notes kept from runner Ask answers
    // (STORE_ACTIONS): the owner's reading of their own Vault. The Vault
    // refuses a member too (shared/vault-core/access.ts).
    'vaultFilePost',
    'vaultNotes',
    'vaultNoteDelete',
    // A device's viewing data in the owner's Vault (STORE_ACTIONS,
    // .specs/analytics.md): the owner's own, from their own devices.
    'engagementPush',
    'engagementQuery',
    // Scan this computer (.specs/runner-vault.md): the runner's machine,
    // read-only, never on the relay (relaySecretsRefusal). It names the
    // owner's browsers, extensions and login items, so it is theirs alone.
    'machineScan',
    // Move to…: files from one of the runner's stores to the other
    // (STORE_ACTIONS), which decides what AI may read them.
    'vaultMove',
    // A long recording cut or moved where it is (STORE_ACTIONS): the
    // owner's own takes.
    'recordingCopy',
    'recordingCopyStatus',
    'recordingCompose',
    // Rename and move inside one store (STORE_ACTIONS): Files on the
    // Runners page, the owner's alone.
    'vaultRename',
    // A folder chat's file changes and a store's audit log (STORE_ACTIONS):
    // only the owner approves, undoes, reads or clears.
    'vaultAskChange',
    'vaultAudit',
    // OneDrive on the runner (STORE_ACTIONS): the owner's Microsoft sign-in
    // and which of their folders Runner reads.
    'vaultOneDrive',
    // The Vault's key (STORE_ACTIONS, .specs/vault.md "Encryption and the
    // Vault key"): the owner's alone.
    'vaultKeyStatus',
    'vaultKeySetupStart',
    'vaultKeySetup',
    'vaultUnlock',
    'vaultLock',
    'vaultKeySettings',
    'vaultKeyChangeStart',
    'vaultKeyChange',
    'vaultErase',
    'vaultSnapshots',
    'vaultSnapshotSettings',
    'vaultSnapshotRun',
    'vaultSnapshotRestore'
  ]);

/** The runner's Vault (.specs/runner-vault.md "Actions"). The daemon answers
 *  these before any board, for the owner, and in Runner for the
 *  members the owner let in (never in the Vault), and never on a relayed
 *  link: vault files travel device to runner only. */
export const STORE_ACTIONS: ReadonlySet<BoardAgentAction> =
  new Set<BoardAgentAction>([
    'vaultStatus',
    'vaultFiles',
    'vaultSearch',
    // A post in a store and its thread: its words. For whoever may read the
    // post (shared/vault-core/postAccess.ts).
    'vaultPost',
    // The factiiis made on the runner: their names. The owner's to change;
    // a reader is told the ones on files they read.
    'vaultFactiii',
    'vaultUploadStart',
    'vaultWrite',
    // An added file's words, heard on the device: never on the relay.
    'vaultTranscript',
    // A file's timed lines: read as the file is.
    'vaultTranscriptCues',
    'vaultDownload',
    'vaultRead',
    'vaultDelete',
    'vaultShareSet',
    'vaultFactiiiShares',
    'vaultPublicSet',
    // Oakbox Ask with the runner's own model reads the Vault, so it is a
    // Vault action: members per access.ts, never on the relay.
    'vaultAskModels',
    'vaultAsk',
    'vaultAskPoll',
    'vaultAskCancel',
    // Its chats live in the Vault's database, on the runner only.
    'vaultChats',
    'vaultChat',
    'vaultChatDelete',
    // Categorize reads every file and writes its tags in the Vault's
    // database: never on the relay. The owner's alone (OWNER_ONLY_ACTIONS).
    'vaultCategorizeStatus',
    'vaultCategorizeStart',
    'vaultCategorizeCancel',
    // A file's text and tags, and the notes kept in the Vault's database:
    // never on the relay. The owner's alone (OWNER_ONLY_ACTIONS).
    'vaultFilePost',
    'vaultNotes',
    'vaultNoteDelete',
    // Move to… between the Vault and Runner: a copy, then the
    // original deleted. Never on the relay. The owner's alone.
    'vaultMove',
    // A long recording's cut or move, on the runner: its bytes and words.
    // Never on the relay. The owner's alone.
    'recordingCopy',
    'recordingCopyStatus',
    'recordingCompose',
    // Rename and move inside one store: file names, never on the relay.
    // The owner's alone.
    'vaultRename',
    // The owner's yes to a folder chat's file changes, and a store's audit
    // log: file names. Never on the relay. The owner's alone.
    'vaultAskChange',
    'vaultAudit',
    // OneDrive on the runner: a Microsoft sign-in code and the owner's
    // folder names. Never on the relay. The owner's alone.
    'vaultOneDrive',
    // Viewing history and its Findings from the owner's devices: never on the relay,
    // which is Factiii's server, and Factiii never sees it.
    'engagementPush',
    'engagementQuery',
    // The Vault's key: the Vault key itself, new or typed, only travels on
    // a direct link.
    'vaultKeyStatus',
    'vaultKeySetupStart',
    'vaultKeySetup',
    'vaultUnlock',
    'vaultLock',
    'vaultKeySettings',
    'vaultKeyChangeStart',
    'vaultKeyChange',
    'vaultErase',
    'vaultSnapshots',
    'vaultSnapshotSettings',
    'vaultSnapshotRun',
    'vaultSnapshotRestore',
    // Any of the above sealed between the device and the store service
    // (.specs/ai-account.md "Store channel"): the runner in the AI account
    // only carries it. Never on the relay, like what it carries.
    'storeSealed'
  ]);

/** The Vault mailbox of secure chat (.specs/secure-chat.md → Vault mailbox;
 *  apps/runner/src/mail). The daemon answers these before any board. Who may
 *  call which is the mailbox's own rule (mail/daemonMail.ts): anyone the
 *  server vouches as in a chat with the owner delivers, the owner's devices
 *  fetch and ack with their own keys, the owner's primary sets it up. Never
 *  on a relayed link: a message for a Vault user never touches the server. */
export const MAIL_ACTIONS: ReadonlySet<BoardAgentAction> =
  new Set<BoardAgentAction>([
    'mailHello',
    'mailSetup',
    'mailDeliver',
    'mailFetch',
    'mailAck',
    'mailStatus'
  ]);

/** Oakbox > Account > Backend's models (.specs/runner-vault-ask.md "Oakbox's
 *  backend: setup, sign-ins, models"). The daemon answers these before any board, for the owner only:
 *  a pull fills the machine's disk and a remove deletes a model every board's
 *  Ask may be using, and a search is what picks the pull. Never on a relayed
 *  link, like the Vault they serve. */
export const LOCAL_AI_ACTIONS: ReadonlySet<BoardAgentAction> =
  new Set<BoardAgentAction>(['localAiList', 'localAiAct', 'localAiSearch']);

/** Factiii's AI features run on the owner's runner (.specs/oakbox.md
 *  "Backend" → AI features): a recording's title, and the like. The daemon
 *  answers them before any board, for the owner only, on their own Claude,
 *  Codex or Ollama. Never on a relayed link: the prompt is the person's words,
 *  and running it on the runner is the point of not sending it to Factiii. */
export const RUNNER_AI_ACTIONS: ReadonlySet<BoardAgentAction> =
  new Set<BoardAgentAction>(['aiPrompt', 'aiPromptInfo']);

/** The runner's Activity (.specs/runner.md "Activity"): its AI jobs, their
 *  logs, Stop and History. The daemon answers them before any board, for the
 *  owner (every job) and members at Shell (the jobs of the boards they have
 *  Shell on); everyone else is refused (apps/runner/src/activity/access.ts).
 *  The relay may carry them, but a log: an `aiPrompt`'s prompt is the
 *  person's words and never goes through Factiii (RUNNER_AI_ACTIONS). */
export const RUNNER_ACTIVITY_ACTIONS: ReadonlySet<BoardAgentAction> =
  new Set<BoardAgentAction>([
    'runnerActivity',
    'runnerJobHistory',
    'runnerJobLog',
    'runnerJobStop',
    'runnerActivitySettings'
  ]);

/** Claude's and Codex's sign-ins (.specs/runner-vault-ask.md "Oakbox's backend: setup, sign-ins, models").
 *  With a board they are that board's engine's, as factiii.com sends them.
 *  With none (an empty spaceSlug) the daemon answers them runner-wide, for
 *  Oakbox: owner only, and never on a relayed link, since Claude's carries
 *  the code that signs the machine in. Both write the runner's one pair of
 *  CLI homes (agent-homes.ts). */
export const RUNNER_SIGNIN_ACTIONS: ReadonlySet<BoardAgentAction> =
  new Set<BoardAgentAction>([
    'cliSignins',
    'claudeLoginStart',
    'claudeLoginCode',
    'claudeLoginCancel',
    'claudeLogout',
    'codexLoginStart',
    'codexLoginCancel',
    'codexLogout',
    'deviceLoginStart',
    'deviceLoginCancel',
    'cliLogout'
  ]);

/** The lowest level that may run `action`, or 'owner' for the owner's own. */
function levelNeeded(action: BoardAgentAction): ChannelLevel {
  if (OWNER_ONLY_ACTIONS.has(action)) return 'owner';
  // A member's app asks for its own level to know what to hide, and a member
  // whose level was just taken away must be able to learn that.
  if (action === 'runnerAccessGet') return 'none';
  if (
    SCREEN_ACTIONS.has(action) ||
    MEMBER_READ_ACTIONS.has(action) ||
    MEMBER_GATE_ACTIONS.has(action) ||
    MEMBER_API_ACTIONS.has(action)
  ) {
    return 'jobs';
  }
  // Everything else is a shell, a card AI session, a file write or a setting
  // of the board.
  return 'shell';
}

/** Whether a channel at `level` on a board may run `action` there. */
export function actionAllowed(
  level: ChannelLevel,
  action: BoardAgentAction
): boolean {
  if (level === 'owner') return true;
  const needed = levelNeeded(action);
  return needed !== 'owner' && levelAtLeast(level, needed);
}

/** What the server vouched for on one link, once checked. */
export type VouchedScope =
  | { role: 'owner'; userId: string; name: string }
  | {
      role: 'member';
      spaceSlugs: string[];
      userId: string;
      name: string;
      /** The server found them in the runner owner's shared vault, and the
       *  runner reported them as let into its Vault. Both halves are checked
       *  again on the runner (shared/vault-core/access.ts). */
      vault?: boolean;
      /** The owner's profile board is public, and the runner reported the
       *  public as let into Runner: read only (vault-core/access.ts). */
      vaultPublic?: boolean;
      /** The boards the server found both them and the owner on, of the ones
       *  the runner said it is on. The runner keeps only the ones it is on
       *  itself; one is enough to read what the owner made public or shared
       *  in Runner (shared/vault-core/postAccess.ts), and nothing else: no
       *  level comes from it. */
      boardIds?: number[];
      /** The server found them in a secure chat with the owner, whose Vault
       *  address names this runner: mail delivery only (MAIL_ACTIONS). */
      mail?: boolean;
      /** With `mail`: a block stands between them, so what they deliver may
       *  not push the owner. Only their taking something back is filed. */
      mailRetract?: boolean;
    };

/** The scope a link arrived with, or null when it is missing or not one the
 *  runner can act on. A link with no scope used to be served as the owner (the
 *  pre-sharing path, when only the owner could connect), which let any server
 *  that left it out hand every peer full control. The runner serves nothing
 *  on a link it has no answer for. Only who and which boards are read: a
 *  level the server adds to a scope is never looked at. */
export function parseVouchedScope(raw: unknown): VouchedScope | null {
  if (!raw || typeof raw !== 'object') return null;
  const scope = raw as Record<string, unknown>;
  const userId = typeof scope.userId === 'string' ? scope.userId : '';
  const name = typeof scope.name === 'string' ? scope.name : '';
  if (scope.role === 'owner') return { role: 'owner', userId, name };
  if (scope.role !== 'member' || !Array.isArray(scope.spaceSlugs)) return null;
  const spaceSlugs = scope.spaceSlugs.filter(
    (slug): slug is string => typeof slug === 'string'
  );
  // A vault-only member names no board: they come for the Vault alone.
  return {
    role: 'member',
    spaceSlugs,
    userId,
    name,
    vault: scope.vault === true,
    vaultPublic: scope.vaultPublic === true,
    boardIds: parseBoardIds(scope.boardIds),
    mail: scope.mail === true,
    // Only ever narrows a mail link: alone it opens nothing.
    mailRetract: scope.mail === true && scope.mailRetract === true
  };
}

/**
 * What the channel behind `scope` has on `spaceSlug`. A member needs both
 * halves: the server says they belong to the board, and the owner gave them a
 * level there. The server's half can only take access away.
 */
export function channelLevel(
  scope: VouchedScope,
  grants: RunnerGrants,
  spaceSlug: unknown
): ChannelLevel {
  if (scope.role === 'owner') return 'owner';
  if (typeof spaceSlug !== 'string' || !scope.spaceSlugs.includes(spaceSlug)) {
    return 'none';
  }
  return grantedLevel(grants, spaceSlug, scope.userId);
}

/** Channel traffic that is not an action: a terminal's keystrokes, the
 *  self-update control, and the video track (the simulator). A terminal is a
 *  shell, so it needs the Shell level; the video needs Jobs. The self-update restarts the
 *  runner (and every job, window and session on it) on a new version, so it
 *  is the owner's alone, whatever the level. */
export type RawChannelUse = 'terminal' | 'runner-control' | 'video';

export function rawUseAllowed(
  level: ChannelLevel,
  use: RawChannelUse
): boolean {
  if (level === 'owner') return true;
  if (use === 'runner-control') return false;
  return levelAtLeast(level, use === 'video' ? 'jobs' : 'shell');
}

const LEVEL_NAMES: Record<RunnerAccessLevel, string> = {
  none: 'None',
  jobs: 'Jobs',
  shell: 'Shell'
};

/** The refusal a member sees. Names the level the action needs, so nobody
 *  hunts for a bug. */
export function refusal(action: BoardAgentAction): string {
  const needed = levelNeeded(action);
  return needed === 'owner'
    ? `Only the owner of this runner can do "${action}".`
    : `"${action}" needs the ${LEVEL_NAMES[needed]} level on this runner. Its owner sets your level in Runner Settings.`;
}

// ── The transport a channel rides, and what a relayed one may not carry ──

/** How a client link reaches the runner: a WebRTC data channel the server
 *  never sees inside, or frames relayed through the server's socket. The
 *  client picks the relay on its own once every WebRTC path fails, so the
 *  user may not know which one they are on. */
export type ChannelTransport = 'webrtc' | 'socket';

/** The code on a refusal from `relaySecretsRefusal`, and the first word of
 *  its message, so a client can tell it from any other error string. */
export const RELAY_REFUSES_SECRETS = 'RELAY_REFUSES_SECRETS';

export const RELAY_SECRETS_REFUSAL = `${RELAY_REFUSES_SECRETS}: this link is relayed through Factiii’s server, which could read what it carries. A password or a secret value only travels on a direct WebRTC link. Jobs, terminals and reads still work here.`;

export const RELAY_STORE_REFUSAL = `${RELAY_REFUSES_SECRETS}: this link is relayed through Factiii’s server, which could read what it carries. Vault files only travel on a direct link to your runner.`;

export const RELAY_MAIL_REFUSAL = `${RELAY_REFUSES_SECRETS}: this link is relayed through Factiii’s server. Messages for a Vault only travel on a direct link to its runner.`;

export const RELAY_LOCAL_AI_REFUSAL = `${RELAY_REFUSES_SECRETS}: this link is relayed through Factiii’s server. Models are managed only on a direct link to your runner.`;

export const RELAY_AI_PROMPT_REFUSAL = `${RELAY_REFUSES_SECRETS}: this link is relayed through Factiii’s server. Your runner runs AI only on a direct link, so the words never pass through Factiii.`;

export const RELAY_SIGNIN_REFUSAL = `${RELAY_REFUSES_SECRETS}: this link is relayed through Factiii’s server. Claude and Codex are signed in only on a direct link to your runner.`;

export const RELAY_GITHUB_SIGNIN_REFUSAL = `${RELAY_REFUSES_SECRETS}: this link is relayed through Factiii’s server. GitHub is connected only on a direct link to your runner.`;

export const RELAY_CLEANUP_REFUSAL = `${RELAY_REFUSES_SECRETS}: this link is relayed through Factiii’s server. Free up space deletes files on your runner, so it only runs on a direct link.`;

export const RELAY_SCAN_REFUSAL = `${RELAY_REFUSES_SECRETS}: this link is relayed through Factiii’s server, which could read what it carries. Scan this computer only runs on a direct link to your runner.`;
export const RELAY_JOB_LOG_REFUSAL = `${RELAY_REFUSES_SECRETS}: this link is relayed through Factiii’s server. A job’s log can hold your prompts, so it only opens on a direct link.`;

export const RELAY_NUKE_REFUSAL = `${RELAY_REFUSES_SECRETS}: this link is relayed through Factiii’s server. A nuke erases everything on your runner, so it only runs on a direct link.`;

/** Actions whose payload always carries a password or a secret value in
 *  plaintext. The invariant (.specs/runner-secrets-gate.md) is that the
 *  password never passes through the server; a relayed link is the server. */
export const RELAY_REFUSED_ACTIONS: ReadonlySet<BoardAgentAction> =
  new Set<BoardAgentAction>([
    'deploySecretsInit',
    'deploySecretsList',
    'deploySecretsSet',
    'deploySecretsUnset',
    'deploySecretsSetFile',
    'deploySecretsUnsetFile',
    'secretFileEnvKeys',
    'secretFileEnvSet',
    'secretFileEnvUnset',
    'setupAuthorize',
    'opsRemoveOldCopy',
    'secretsChangePassword',
    'secretTierSet',
    'unattendedJobAllow',
    'secretsExportBackup',
    'secretsOpenBackup',
    'secretsImportBackupPlan',
    'secretsImportBackupApply',
    'secureUnlock',
    'runnerMigrateExport',
    'runnerMigrateImport',
    'runnerMigrateServers'
  ]);

const nonEmptyString = (value: unknown): boolean =>
  typeof value === 'string' && value !== '';

/**
 * The refusal for `action` with `payload` on a channel of `transport`, or
 * null. A direct channel is never refused here. On the relay, every action
 * in RELAY_REFUSED_ACTIONS is, and so is one that carries a password or a
 * token only sometimes: a gate or inbox answer WITH a password (a deny
 * carries none and may pass), and setConfig WITH a GitHub token. An
 * encrypted secret update (`secret-submit`) never comes this way: it is a
 * server-relayed call that already arrives as ciphertext to the runner's key.
 * Enforced here, in the runner, because the client hiding a field proves
 * nothing.
 */
export function relaySecretsRefusal(
  transport: ChannelTransport,
  action: BoardAgentAction,
  payload: unknown
): string | null {
  if (transport !== 'socket') return null;
  if (RELAY_REFUSED_ACTIONS.has(action)) return RELAY_SECRETS_REFUSAL;
  if (STORE_ACTIONS.has(action)) return RELAY_STORE_REFUSAL;
  if (MAIL_ACTIONS.has(action)) return RELAY_MAIL_REFUSAL;
  if (LOCAL_AI_ACTIONS.has(action)) return RELAY_LOCAL_AI_REFUSAL;
  if (RUNNER_AI_ACTIONS.has(action)) return RELAY_AI_PROMPT_REFUSAL;
  if (action === 'runnerJobLog') return RELAY_JOB_LOG_REFUSAL;
  // A sign-in code (Claude's pasted code, Codex's device code) travels only
  // on a direct link, with a board or without (RUNNER_SIGNIN_ACTIONS;
  // .specs/runner-security-review.md finding 1).
  if (
    action === 'claudeLoginCode' ||
    action === 'codexLoginStart' ||
    action === 'deviceLoginStart'
  ) {
    return RELAY_SIGNIN_REFUSAL;
  }
  // GitHub's device sign-in hands back a user code: whoever reads it off the
  // relay can approve it with their own GitHub account, and the board then
  // pushes as them. Same rule as the two above.
  if (action === 'githubStartDeviceCode') return RELAY_GITHUB_SIGNIN_REFUSAL;
  const p = (payload ?? {}) as Record<string, unknown>;
  if (
    (action === 'secretsAuthAnswer' || action === 'secretsInboxAnswer') &&
    nonEmptyString(p['password'])
  ) {
    return RELAY_SECRETS_REFUSAL;
  }
  // Turning the unattended tier on takes the password; off takes none and
  // only takes access away, so it may pass.
  if (action === 'unattendedSet' && p['on'] !== false) {
    return RELAY_SECRETS_REFUSAL;
  }
  if (action === 'setConfig' && nonEmptyString(p['githubToken'])) {
    return RELAY_SECRETS_REFUSAL;
  }
  if (action === 'gitConnectionAct' && p['op'] === 'addToken') {
    return RELAY_SECRETS_REFUSAL;
  }
  if (action === 'machineCleanup' && p['confirm'] === true) {
    return RELAY_CLEANUP_REFUSAL;
  }
  // Not a secret, but it erases every one, and its plan names every board:
  // a server that relays the link must never reach it, plan or run.
  if (action === 'runnerNuke') return RELAY_NUKE_REFUSAL;
  // What a scan finds on the machine is the owner's, like the Vault the
  // report may be kept in: the server that relays the link never sees it.
  if (action === 'machineScan') return RELAY_SCAN_REFUSAL;
  return null;
}

// ── Calls relayed by the server (no data channel) ──

/** What the server relays on a runner's socket, by the event it arrives on. */
export type RelayedCall =
  | 'job-list'
  | 'job-call'
  | 'secret-submit'
  | 'recipient-request'
  | 'audit-read';

export const NO_JOBS_ACCESS =
  'The owner of this runner has not given you the Jobs level on this board.';

/** Whether a channel at `level` runs a job marked `dangerous` at once: the
 *  owner, and a member at Shell (a shell as the runner user can read the
 *  job's keys anyway). A member at Jobs waits for the owner's approval of
 *  each such call. */
export function runsDangerousJobs(level: ChannelLevel): boolean {
  return levelAtLeast(level, 'shell');
}

/** Whether a session on this runner (a terminal, a card AI, a Chat or Code
 *  session: the normal OS user) runs a job marked `dangerous` at once.
 *  Without the ops user, yes: a shell as the runner user can read the job's
 *  keys anyway. With the ops user on (`opsMode`, .specs/ops-user.md), no: the
 *  session cannot read them any more, so each call waits for the runner
 *  owner's approval, like a member at Jobs. Only the owner's own answer in
 *  the app runs it (dangerousApprovalAnswer checks the owner by id). */
export function sessionRunsDangerousJobs(opsMode: boolean): boolean {
  return !opsMode;
}

/**
 * Whether a call of `job` must wait for the runner owner's approval (the
 * level is checked before this). False for a job that is not marked
 * dangerous, and for the owner, a member at Shell, or a session on the
 * runner while the ops user is off (`mayRunDangerous`, runsDangerousJobs,
 * sessionRunsDangerousJobs). Never a refusal: the call waits instead
 * (owner-approval.ts).
 */
export function needsOwnerApproval(
  job: { dangerous?: boolean } | undefined,
  mayRunDangerous: boolean
): boolean {
  return job?.dangerous === true && !mayRunDangerous;
}

export const OWNER_ONLY =
  'Only the owner of this runner can read its audit log.';

/**
 * Whether the runner accepts a server-relayed call from `actorUserId` on
 * `spaceSlug`. The server checks too; this is the runner not relying on it
 * alone.
 *
 * - The audit log is the owner's, whatever the level.
 * - Everything else needs the Jobs level on that board, unless the actor IS
 *   the owner.
 * - A job marked `dangerous` from a member below Shell is not refused: the
 *   job runner holds it for the owner's approval, on the definition it runs
 *   (needsOwnerApproval), whichever road the call took.
 *
 * An unknown owner id (a token that carries none) matches nobody, so the
 * check fails closed rather than open. Returns the refusal, or null.
 */
export function relayedCallRefusal(opts: {
  call: RelayedCall;
  grants: RunnerGrants;
  spaceSlug: string;
  ownerUserId: string | null;
  actorUserId: string;
}): string | null {
  const isOwner =
    opts.ownerUserId !== null &&
    opts.ownerUserId !== '' &&
    String(opts.actorUserId) === opts.ownerUserId;
  if (opts.call === 'audit-read') return isOwner ? null : OWNER_ONLY;
  if (isOwner) return null;
  const level = grantedLevel(opts.grants, opts.spaceSlug, opts.actorUserId);
  return levelAtLeast(level, 'jobs') ? null : NO_JOBS_ACCESS;
}

/**
 * The owner's user id from the runner's own pairing token. The server signs
 * `{ type: 'runner', runnerId, userId }` (apps/server/src/routers/runners.ts)
 * with `userId` = the owner. The runner holds this token as its credential,
 * so reading its payload needs no verification: it is not a claim from a
 * caller. Null when the token is not a JWT or carries no user.
 */
export function ownerIdFromRunnerToken(token: string): string | null {
  const payload = token.split('.')[1];
  if (!payload) return null;
  try {
    const json = JSON.parse(
      Buffer.from(payload, 'base64url').toString('utf-8')
    ) as { userId?: unknown };
    const id = json.userId;
    return typeof id === 'number' || (typeof id === 'string' && id !== '')
      ? String(id)
      : null;
  } catch {
    return null;
  }
}

/** The runner's own id from the same pairing token (`runnerId`), for the
 *  desktop app to name the runner it paired (`factiii-runner status`). Null
 *  when the token is not a JWT or carries none. */
export function runnerIdFromRunnerToken(token: string): number | null {
  const payload = token.split('.')[1];
  if (!payload) return null;
  try {
    const json = JSON.parse(
      Buffer.from(payload, 'base64url').toString('utf-8')
    ) as { runnerId?: unknown };
    const id = Number(json.runnerId);
    return Number.isSafeInteger(id) && id > 0 ? id : null;
  } catch {
    return null;
  }
}
