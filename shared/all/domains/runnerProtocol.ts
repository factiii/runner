import type { BoardAgentAction } from './electron';

// The versioned protocol between the apps, the server and the runner
// (.specs/versioning.md "Protocol"). Each side announces what it supports when
// it connects; a feature the other side lacks is turned off cleanly (hidden,
// skipped, or refused with words the person can act on) instead of failing
// on a strict schema, an unknown action or an ack that never comes.
//
// - Runner → apps: the `runner-info` frame on every channel open carries
//   `protocol` and `features`.
// - App → runner: a `client-hello` frame right after the link opens. A runner
//   from before it ignores the frame (it reads `dispatch` frames only).
// - Runner ↔ server: `runner:hello` (acked with the server's own hello), and
//   `features` on every `runner:heartbeat`. A server from before it never
//   acks: no answer in time leaves the server unknown (everything as before
//   the handshake) and the runner asks again (serverPeer.ts); an answer that
//   is not a hello is `LEGACY_SERVER_FEATURES`.
//
// A name a side does not know is dropped (it is newer than this side), never
// an error. A runner that announces nothing is from before the handshake: its
// features are read off its version (`LEGACY_RUNNER_SINCE`).

/** The wire's own version. It changes only with a runner major version; every
 *  1.x side speaks 1. */
export const RUNNER_PROTOCOL = 1;

/** What a runner can do that an app or the server must know before using it.
 *  Add a name when a release adds an action, a payload field or a socket
 *  event a peer may call; never rename or remove one inside 1.x. */
export const RUNNER_FEATURES = [
  /** `runner:routine-due` (0.40.0). */
  'routines',
  /** Git connections at the runner root (0.41.0). */
  'gitConnections',
  /** Member levels None / Jobs / Shell (0.42.0). */
  'memberLevels',
  /** The Vault key actions: status, setup, unlock, lock, change (0.42.0). */
  'vaultKey',
  /** `aiPromptInfo`, and `images` on `aiPrompt` (0.42.0). */
  'aiPromptImages',
  /** The Activity tab's actions (card 9b50ee2e). */
  'activity',
  /** `simulatorBoot`, `simulatorCatalog`, `simulatorCreate`. */
  'simulatorBoot',
  /** `browserList`, `browserAttach`, `browserDetach`, `browserInput`
   *  (.specs/browser-panel.md). */
  'browserPanel',
  /** `runner:session-op`: sessions across runners (card 6336db91). */
  'sessionOps',
  /** Reads the app's `client-hello`. */
  'clientHello',
  /** Updates itself when a release is out, and rolls back a release that
   *  fails to start (selfUpdate.ts, supervisor.ts). */
  'autoUpdate',
  /** Hands a tunnel's frpc a frp-only credential (`runner:tunnel-token`),
   *  never its access token, so the server may give it a short-lived one. */
  'tunnelCredential',
  /** `autoUpdateGet` / `autoUpdateSet`: Software > "Update automatically"
   *  and the last update's outcome (runnerAutoUpdate.ts). */
  'autoUpdateSetting',
  /** `vaultErase`: erase a Vault whose key is lost. */
  'vaultErase',
  /** The Vault mailbox of secure chat: `mailHello`, `mailSetup`,
   *  `mailDeliver`, `mailFetch`, `mailAck`, `mailStatus`, and
   *  `runner:mail-wake` to the server. */
  'vaultMail',
  /** `mailRetract` on a mail link: someone a block stands with may deliver
   *  only without a push, so their delete can still reach the owner. Muted
   *  chats named on `mailFetch` get no push. */
  'vaultMailRetract',
  /** `message` on `cardExecute`: a terminal session's opening message, sent
   *  once its workspace is ready (the board's first session). */
  'sessionOpeningMessage',
  /** `repoDefaults`: the install and dev commands a board's repository
   *  names. */
  'repoDefaults',
  /** `vaultSnapshots` and its settings, run and restore: the Vault's nightly
   *  ciphertext backups. */
  'vaultSnapshots',
  /** Every session names its holder, and `sessionMessageAnswer` answers a
   *  message held from another person's session. */
  'sessionHolders',
  /** `vaultOneDrive`: the runner signs in to OneDrive and syncs folders into
   *  Runner. */
  'runnerOneDrive',
  /** Files on the Runners page (.specs/runner-chat-files.md): `folder` on
   *  `vaultFiles`, `vaultSearch` and `vaultAsk` (a folder chat), and
   *  `vaultRename`. */
  'vaultFolders',
  /** A folder chat's drafts, change list and approvals (`vaultAskChange`,
   *  `changes` on a turn) and each store's audit log (`vaultAudit`). */
  'vaultChanges',
  /** `recordingCopy` and `recordingCopyStatus`: a long recording cut or
   *  moved where its file is (.specs/screen-recording-places.md → Long recordings). */
  'recordingCopy',
  /** `recordingCompose`: a new video made from earlier recordings
   *  (.specs/screen-recording.md → Make a video), followed with
   *  `recordingCopyStatus`. */
  'recordingCompose',
  /** `muted` and `volume` on a `recordingCompose` clip: the clip's sound in
   *  the new video (.specs/screen-recording.md → Make a video). */
  'recordingComposeSound',
  /** `verticalMode` on `recordingCompose` and `crop` on a clip: a vertical
   *  video zoomed to fill its frame (.specs/screen-recording.md → Make a
   *  video). */
  'recordingComposeFill',
  /** `shape` on `recordingCompose`: the new video's ratio, wide, tall,
   *  square or any other, in place of `vertical` (.specs/screen-recording.md
   *  → Make a video). */
  'recordingComposeShape',
  /** `transition` on a `recordingCompose` clip: a fade, slide, wipe or zoom
   *  into the next clip (.specs/screen-recording.md → Make a video). */
  'recordingComposeTransitions',
  /** `audio` and `duck` on `recordingCompose`: sounds mixed under the
   *  clips (.specs/screen-recording.md → Make a video). */
  'recordingComposeAudio',
  /** `overlays` on `recordingCompose`: videos and images drawn over the
   *  clips (.specs/screen-recording.md → Make a video, "Overlays"). */
  'recordingComposeOverlays',
  /** `marks` on `recordingCompose`: text and built-in stickers drawn on
   *  the video (.specs/screen-recording.md → Make a video). */
  'recordingComposeMarks',
  /** `vaultTranscript`: an added video's or audio file's words, heard on
   *  the device, stored with it (.specs/runner-vault.md "Speech"). */
  'vaultTranscript',
  /** `vaultTranscriptCues`: a stored video's timed lines, heard by the
   *  runner (or sent with `vaultTranscript`), for captions without the
   *  browser hearing the file (.specs/runner-vault.md "Speech"). */
  'vaultTranscriptCues',
  /** `runner:ai-prompt`: the server asks the owner's own AI for a feature it
   *  starts itself (a private post's auto-tag, .specs/auto-tag.md). */
  'serverAiPrompt',
  /** `runner:youtube-transcript`: the server asks the owner's runner to
   *  fetch a YouTube transcript with its own yt-dlp and keep it there
   *  (.specs/scrapers.md → "YouTube on the runner"). */
  'youtubeTranscript',
  /** `runnerMigrateExport`, `runnerMigrateImport`, `runnerMigrateServers`:
   *  Move to a new runner from the app (.specs/runner-lifecycle.md). */
  'runnerMigrate',
  /** The scratchpad lists files in folders (`qa/shot.png`) and
   *  `scratchpadDeleteFolder` deletes one (.specs/scratchpad.md). */
  'scratchpadFolders',
  /** `scratchpadReview` and `review` on scratchpadList items: an Approved
   *  tick and a comment per item (.specs/scratchpad.md "Reviews"). */
  'scratchpadReviews',
  /** `scratchpadSearch`: the text items whose contents hold a query, for
   *  the panel's search box (.specs/scratchpad.md "Search"). */
  'scratchpadSearch',
  /** More than one repo on a board (.specs/multi-repo-boards.md): `repoAdd`,
   *  `repoRemove`, `repos` on getConfig, and `repo` on cardExecute,
   *  cardRemoteBranches, repoDefaults and start_session. */
  'multiRepo',
  /** `audit` on `runner:job-end` (the audit log's line count and last
   *  line's hash), and `checkLine` on `auditRead`, answered with `lineHash`
   *  and `clearedAt` (.specs/runner-secrets-gate.md "Audit log"). */
  'auditHead',
  /** `readinessSet`: Server > Stays up by itself's on/off button for a
   *  setting the Mac's own user may change (serverReadiness.ts
   *  READINESS_TOGGLES). */
  'readinessToggle',
  /** `storeSealed`: store calls sealed between the device and the store
   *  service in the person's account (.specs/ai-account.md "Store channel"). */
  'storeChannel',
  /** The unattended secrets tier: `unattendedState`, `unattendedSet`,
   *  `secretTierSet`, `unattendedJobAllow`, `unattendedJobRevoke`
   *  (.specs/runner-secrets-unattended.md). */
  'unattendedTier'
] as const;
export type RunnerFeature = (typeof RUNNER_FEATURES)[number];

/** What the server can do that a runner must know before relying on it. */
export const SERVER_FEATURES = [
  /** `runner:sessions` and `runner:session-relay` (card 6336db91). */
  'sessionRelay',
  /** `runner:job-stopped`, which tells a job's starter (Activity). */
  'jobStopped',
  /** `runner:tunnel-token`: a frp-only credential for `factiii-expose`, so a
   *  tunnel no longer holds the runner's access token. */
  'tunnelToken'
] as const;
export type ServerFeature = (typeof SERVER_FEATURES)[number];

/** A server whose answer to `runner:hello` is not a hello: none of the
 *  above. (No answer at all is unknown, not this: serverPeer.ts.) */
export const LEGACY_SERVER_FEATURES: readonly ServerFeature[] = [];

/** What an app can do that a runner may need to know. None yet: the list is
 *  here so a 1.x runner can gate a frame on it without a new handshake. */
export const CLIENT_FEATURES: readonly string[] = [];

/** For a runner from before the handshake (it sends no `features`): the
 *  release each feature came in. A feature not listed here came after the
 *  handshake, so such a runner lacks it. */
const LEGACY_RUNNER_SINCE: Partial<Record<RunnerFeature, string>> = {
  routines: '0.40.0',
  gitConnections: '0.41.0',
  memberLevels: '0.42.0',
  vaultKey: '0.42.0',
  aiPromptImages: '0.42.0'
};

/** The runner action that needs a feature, for the app's gate before it
 *  sends one (shared/utils/helpers/runnerPeer.ts). An action not listed is
 *  as old as the handshake. */
export const ACTION_FEATURE: Partial<Record<BoardAgentAction, RunnerFeature>> =
  {
    sessionMessageAnswer: 'sessionHolders',
    runnerActivity: 'activity',
    runnerJobHistory: 'activity',
    runnerJobLog: 'activity',
    runnerJobStop: 'activity',
    runnerActivitySettings: 'activity',
    simulatorBoot: 'simulatorBoot',
    simulatorCatalog: 'simulatorBoot',
    simulatorCreate: 'simulatorBoot',
    browserList: 'browserPanel',
    browserAttach: 'browserPanel',
    browserDetach: 'browserPanel',
    browserInput: 'browserPanel',
    aiPromptInfo: 'aiPromptImages',
    vaultKeyStatus: 'vaultKey',
    vaultKeySetupStart: 'vaultKey',
    vaultKeySetup: 'vaultKey',
    vaultUnlock: 'vaultKey',
    vaultLock: 'vaultKey',
    vaultKeySettings: 'vaultKey',
    vaultKeyChangeStart: 'vaultKey',
    vaultKeyChange: 'vaultKey',
    vaultErase: 'vaultErase',
    vaultOneDrive: 'runnerOneDrive',
    vaultRename: 'vaultFolders',
    vaultAskChange: 'vaultChanges',
    vaultAudit: 'vaultChanges',
    storeSealed: 'storeChannel',
    recordingCopy: 'recordingCopy',
    recordingCopyStatus: 'recordingCopy',
    recordingCompose: 'recordingCompose',
    vaultTranscript: 'vaultTranscript',
    vaultTranscriptCues: 'vaultTranscriptCues',
    vaultSnapshots: 'vaultSnapshots',
    vaultSnapshotSettings: 'vaultSnapshots',
    vaultSnapshotRun: 'vaultSnapshots',
    vaultSnapshotRestore: 'vaultSnapshots',
    autoUpdateGet: 'autoUpdateSetting',
    autoUpdateSet: 'autoUpdateSetting',
    repoDefaults: 'repoDefaults',
    mailHello: 'vaultMail',
    mailSetup: 'vaultMail',
    mailDeliver: 'vaultMail',
    mailFetch: 'vaultMail',
    mailAck: 'vaultMail',
    mailStatus: 'vaultMail',
    runnerMigrateExport: 'runnerMigrate',
    runnerMigrateImport: 'runnerMigrate',
    runnerMigrateServers: 'runnerMigrate',
    scratchpadDeleteFolder: 'scratchpadFolders',
    scratchpadReview: 'scratchpadReviews',
    scratchpadSearch: 'scratchpadSearch',
    repoAdd: 'multiRepo',
    repoRemove: 'multiRepo',
    readinessSet: 'readinessToggle'
  };

/** One side's announcement, as read off the wire. */
export type ProtocolHello = { protocol: number; features: string[] };

const MAX_FEATURES = 200;
const MAX_FEATURE_CHARS = 64;

/** A peer's hello, or null when it sent none (a side from before the
 *  handshake). Never throws: whatever the other side sent, at worst it reads
 *  as "announced nothing". */
export function parseHello(raw: unknown): ProtocolHello | null {
  if (!raw || typeof raw !== 'object') return null;
  const { protocol, features } = raw as {
    protocol?: unknown;
    features?: unknown;
  };
  if (!Array.isArray(features)) return null;
  return {
    protocol:
      typeof protocol === 'number' && Number.isInteger(protocol) && protocol > 0
        ? protocol
        : RUNNER_PROTOCOL,
    features: features
      .slice(0, MAX_FEATURES)
      .filter(
        (f): f is string =>
          typeof f === 'string' && f.length > 0 && f.length <= MAX_FEATURE_CHARS
      )
  };
}

/** The names both sides know: `announced` filtered to `known`. */
export function negotiate<F extends string>(
  known: readonly F[],
  announced: readonly string[]
): F[] {
  const said = new Set(announced);
  return known.filter((name) => said.has(name));
}

const parseSemver = (version: string): [number, number, number] | null => {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(version.trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
};

/** `a` is the same release as `b` or newer. */
export function versionAtLeast(a: string, b: string): boolean {
  const x = parseSemver(a);
  const y = parseSemver(b);
  if (!x || !y) return false;
  for (let i = 0; i < 3; i++) {
    if (x[i] !== y[i]) return x[i] > y[i];
  }
  return true;
}

/** What a runner supports: what it announced, else what its version had
 *  (a runner from before the handshake). No version and no announcement
 *  (nothing heard yet) is null: the caller does what it did before. */
export function runnerFeaturesOf(
  version: string | null | undefined,
  announced: unknown
): RunnerFeature[] | null {
  const hello = parseHello(announced);
  if (hello) return negotiate(RUNNER_FEATURES, hello.features);
  if (!version) return null;
  return RUNNER_FEATURES.filter((name) => {
    const since = LEGACY_RUNNER_SINCE[name];
    return since !== undefined && versionAtLeast(version, since);
  });
}

/** What the server supports, from its answer to `runner:hello`. No answer
 *  (a server from before it) is the legacy set. */
export function serverFeaturesOf(answer: unknown): ServerFeature[] {
  const hello = parseHello(answer);
  return hello
    ? negotiate(SERVER_FEATURES, hello.features)
    : [...LEGACY_SERVER_FEATURES];
}

/** The words for an action the runner is too old for. */
export function runnerTooOld(version: string | null | undefined): string {
  return `This runner${version ? ` (v${version})` : ''} is too old for this. Update the runner to use it.`;
}

/** Why `action` may not go to a runner with `features`, or null when it may.
 *  Unknown features (nothing heard yet) never refuse. */
export function actionRefusal(
  action: string,
  features: readonly RunnerFeature[] | null,
  version?: string | null
): string | null {
  if (!features) return null;
  const needs = ACTION_FEATURE[action as BoardAgentAction];
  if (!needs || features.includes(needs)) return null;
  return runnerTooOld(version);
}

/** The runner's `runner-info` frame. */
export function runnerInfoFrame(version: string): {
  type: 'runner-info';
  version: string;
  protocol: number;
  features: RunnerFeature[];
} {
  return {
    type: 'runner-info',
    version,
    protocol: RUNNER_PROTOCOL,
    features: [...RUNNER_FEATURES]
  };
}

/** The app's `client-hello` frame. */
export function clientHelloFrame(): {
  type: 'client-hello';
  protocol: number;
  features: string[];
} {
  return {
    type: 'client-hello',
    protocol: RUNNER_PROTOCOL,
    features: [...CLIENT_FEATURES]
  };
}
