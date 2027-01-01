import {
  type AgentState,
  type BoardAgentActionMap,
  type CardAISessionSummary,
  type DeviceLoginCli,
  type RunnerAccessLevel,
  type RunnerAccessState,
  type RunnerGrants,
  type RunnerHealthAlert
} from '@shared/all/domains/electron';
import {
  RUNNER_JOB_ENGINES,
  RUNNER_NOT_SERVED_SPACE,
  type RunnerJobEngine
} from '@shared/all/domains/runnerActivity';
import { isAgentProvider } from '@shared/all/helpers/board-agent-core/providers';
import {
  listMachineSkills,
  readMachineSkill
} from '@shared/all/helpers/board-agent-core/host-skills';
import type {
  ClientToServerEvents,
  RTCIceCandidateInit,
  RTCSessionDescriptionInit,
  RunnerScope,
  RunnerSessionEndPhase,
  ServerToClientEvents
} from '@shared/all/domains/socket';
import { agentSettledPhase } from '@shared/all/domains/socket';
import {
  parseHello,
  type ProtocolHello,
  runnerInfoFrame
} from '@shared/all/domains/runnerProtocol';
import type { RunnerOffers } from '@shared/all/domains/sessionRelay';
import {
  type ActionContext,
  BoardAgentEngine,
  createEventSink,
} from '@shared/all/helpers/board-agent-core';
import {
  answerSessionOp,
  type HypervisorHost,
  MCP_SESSION_CAP,
  sameHolder
} from '@shared/all/helpers/board-agent-core/session-hypervisor';
import {
  actionAllowed,
  type ChannelLevel,
  channelLevel,
  type ChannelTransport,
  grantedLevel,
  levelAtLeast,
  ownerIdFromRunnerToken,
  parseKnownAccessLevel,
  parseVouchedScope,
  rawUseAllowed,
  RELAY_REFUSES_SECRETS,
  type RelayedCall,
  relayedCallRefusal,
  relaySecretsRefusal,
  STORE_ACTIONS,
  LOCAL_AI_ACTIONS,
  RUNNER_ACTIVITY_ACTIONS,
  RUNNER_AI_ACTIONS,
  MAIL_ACTIONS,
  RELAY_SIGNIN_REFUSAL,
  RUNNER_SIGNIN_ACTIONS,
  refusal,
  runsDangerousJobs,
  PUBLIC_VAULT_MEMBER,
  type VouchedScope,
  withGrant
} from '@shared/all/helpers/board-agent-core/runner-access';
import {
  decideScreenUse,
  type ScreenHold,
  screenHolderView,
  screenUse
} from '@shared/all/helpers/board-agent-core/screen-holder';
import {
  chunkWire,
  makeChunkReassembler
} from '@shared/all/helpers/wireChunk';
import { youtubeTranscriptFrameSchema } from '@shared/all/validators/youtubeTranscript';
import {
  autoUpdateSetSchema,
  isVaultLocked,
  keepAwakeSetSchema,
  routineDueFrameSchema,
  runnerSkillsFrameSchema,
  sessionOpSchema,
  RUNNER_NO_SUCH_JOB_CALL,
  RUNNER_SLEEP_MAX_SESSIONS,
  type RunnerSleepSnapshot,
  VAULT_LOCKED_CODE
} from '@shared/all/validators';
import { randomBytes } from 'crypto';
import { hostname } from 'os';
import fs from 'fs';
import {
  type DataChannel as NDCDataChannel,
  DescriptionType,
  type IceServer,
  PeerConnection,
  type Direction,
  type Track,
  Video,
  type RelayType
} from 'node-datachannel';
import {
  H264Packetizer,
  negotiatedH264PayloadType,
  negotiatedMid
} from '@shared/all/helpers/board-agent-core/rtp-h264';
import os from 'os';
import path from 'path';
import { io, type Socket } from 'socket.io-client';

import {
  CODEX_ACCESS_DEFAULT,
  type CodexAccess
} from '@shared/all/helpers/board-agent-core/codex-permissions';
import { type ExecTarget, hostTarget } from '@shared/all/helpers/board-agent-core/exec';
import { revokeGithubTokenViaServer } from '@shared/all/helpers/board-agent-core/github-auth';
import { isSecondRunner, runnerDir } from '@shared/all/helpers/board-agent-core/runner-dir';
import { type AgentStoreCall, CALENDAR_TOOL } from '@shared/all/helpers/board-agent-core/store-tools';
import { TerminalManager } from '@shared/all/helpers/terminal-ai/terminal';

import {
  credentialStoreStatus,
  getConfiguredConnections,
  boardFiles,
  listConfiguredSlugs,
  listSessionSlugs,
  localConfigProvider
} from './agent-adapter';
import {
  readRunnerConfig,
  type RunnerConfig,
  writeRunnerConfig
} from './config';
import {
  levelChangeCuts,
  readRunnerGrants,
  writeRunnerGrants
} from './access';
import {
  type ActivityHost,
  createActivityHost,
  readOllamaService
} from './activity/daemonActivity';
import type { JobStart } from './activity/registry';
import { boardLabel, describeBoard, knownBoards, noteBoard, rekeyBoard } from './boardRegistry';
import { removeDesktopViewLeftovers } from './cleanup';
import { defaultScanDeps, scanMachine } from './machineScan';
import { handleMigrateAction, MIGRATE_ACTIONS } from './migrate';
import { createDaemonNuke, type DaemonNuke } from './daemonNuke';
import { keepLogLimited } from './logLimit';
import { machineNukeHost, stopTmuxSessionsIn, unpairOverSocket } from './nukeHost';
import { watchProcessCount } from './processWatch';
import { watchMachineHealth } from './healthWatch';
import { daemonDevVm } from './devVm';
import { daemonOps, opsEnabled } from './ops';
import { KeepAwake, workFromActivity } from './keepAwake';
import { LidHold, readThermal } from './lidHold';
import { localAiMachine, run } from './machine';
import { runningServices } from './machineHealthIo';
import { createRunnerConnections, personOf, type RunnerConnectionsHost } from './runnerConnections';
import { writeRunnerOnline } from '@shared/all/helpers/runnerOnline';
import { CONFIG_DIR, safeSlug } from './paths';
import { readinessSet, serverReadiness } from './serverReadinessIo';
import { startStatusHeartbeat } from './statusPage';
import { promptPassword } from './promptPassword';
import { reportedRoutineSessions, watchRoutineSession } from './routineWatch';
import {
  createRelayRemote,
  sessionFilesConfig,
  createSessionsReporter,
  probeRunnerOffers,
  RELAY_ACK_TIMEOUT_MS,
  sessionsReport
} from './sessionRelay';
import { createOnboardingStarter, watchOnboardingRequest } from './onboarding';
import {
  createServerPeer,
  runnerHello,
  SERVER_HELLO_TIMEOUT_MS,
  SERVER_NO_SESSION_RELAY
} from './serverPeer';
import {
  createTokenKeeper,
  heartbeatIntervalMs,
  RUNNER_TOKEN_REFRESH_ACK_TIMEOUT_MS,
  RUNNER_TUNNEL_TOKEN_ACK_TIMEOUT_MS,
  tunnelCredential,
  takeRefreshToken
} from './runnerToken';
import {
  currentVersion,
  installLatest,
  isRelaunchAfterUpdate,
  latestAvailable,
  RESTART_FOR_UPDATE
} from './selfUpdate';
import { startAutoUpdate } from './autoUpdate';
import {
  HEALTHY_AFTER_MS,
  hasFailed,
  markUpdateHealthy,
  readAutoUpdateState,
  readUpdateSettings,
  recordLastUpdate,
  setAutoUpdate
} from './updateSafety';
import type { LocalAiTags } from './localAiTags';
import type { PartsManager } from './partsManager';
import { type CliSignins, machineCliSignins } from './cliSignins';
import {
  createGitConnectionsHost,
  type GitConnectionsHost,
  reconcileGitConnections
} from './gitConnections';
import { createLocalAiTags, createPartsManager } from './runnerParts';
import { type AiPromptEngines, aiPromptInfo, answerAiPrompt } from './vault/aiPrompt';
import { machineAskEngines, ollamaBaseUrl } from './vault/askEngines';
import { machineCategorizeEngines } from './vault/categorizeEngine';
import { createDaemonMail, type DaemonMail, isMailOnly, mailLinkAllowed } from './mail/daemonMail';
import { createDaemonVault, type DaemonVault, type DaemonVaultOptions } from './vault/daemonVault';
import { aiAccountStoreSocket } from './store/aiSide';
import { remoteDaemonVault } from './store/client';
import { aiAccountGatekeeper, callGatekeeper } from './gatekeeper/serve';
import { FindingsJob } from './vault/findingsJob';
import { createApi } from './remote/api';
import { vaultEmbedder } from './vault/embedder';
import { runnerServiceHost } from './runnerService';
import { serviceLogFile } from './service';
import {
  convertVaultFilesAndReport,
  runSecureAction,
  SECURE_ACTIONS
} from './secureActions';
import {
  SecureStoreError,
  type SecureStoreStatus,
  unlock
} from './secureStore';
import {
  isFirstStartOfVersion,
  shouldPromptForUnlock,
  watchForUnlock
} from './unlockPrompt';
import {
  runAuthenticatorBackupAction,
  AUTHENTICATOR_BACKUP_ACTIONS,
  AuthenticatorBackupStore
} from './authenticatorBackupStore';
import { sendFrameToHolder, type VideoSink } from './video-fanout';
import { saveYoutubeTranscript } from './youtubeTranscript';

/** How often a runner that started locked looks for an unlock done outside it
 *  (`factiii-runner password` in another process). Only while it is locked. */
const EXTERNAL_UNLOCK_POLL_MS = 5_000;
/** How long the runner waits for the server to name its boards on connect.
 *  A server from before `runner:board-names` never answers. */
const BOARD_NAMES_ACK_TIMEOUT_MS = 10_000;

type TypedSocket = Socket<ServerToClientEvents, ClientToServerEvents>;

type RunnerOfferData = {
  fromSocketId: string;
  offer: RTCSessionDescriptionInit;
  // Correlation id from the dialling peer, relayed by the server. Sent back on
  // the link report so all three sides of a handshake share one key.
  linkId?: string;
  // Server-vouched: which boards this connection may see/control (owner = all).
  scope?: RunnerScope;
  // Minted by the server and sent with the offer, because the runner has no
  // session of its own to ask with. Absent on an older server.
  iceServers?: {
    urls: string | string[];
    username?: string;
    credential?: string;
  }[];
};

/** One client's link, whatever carries it: a WebRTC data channel, or frames
 *  relayed through the server socket for networks that block WebRTC. Shaped
 *  after node-datachannel's DataChannel, which satisfies it as it is. */
type Wire = {
  sendMessage(frame: string): boolean;
  onOpen(cb: () => void): void;
  onMessage(cb: (msg: string | Buffer) => void): void;
  onClosed(cb: () => void): void;
};

// Per-channel access from the offer's server-vouched scope. A link with no
// scope is refused (parseVouchedScope); it used to be the legacy owner path
// (pre-sharing, only the owner could connect) and got full access.
// `userId` + `name` are who is on the other end, for the unlock window and the
// audit log; an older server sends neither, and '' / 'Owner' stand in.
// One object per link, so it also names the link: the holder of the video
// stream is the scope object of the peer that attached.
type ChannelScope = VouchedScope;

/** What a dispatch needs to know about access. The levels and the video
 *  hold live in startDaemon; a dispatch only asks. */
type ChannelAccess = {
  /** What this channel has on a board (runner-access.ts). */
  level: (scope: ChannelScope, spaceSlug: unknown) => ChannelLevel;
  /** The board's access as this channel may see it. */
  state: (scope: ChannelScope, spaceSlug: string) => RunnerAccessState;
  /** Whether this channel runs dangerous jobs on a board without the
   *  owner's approval per call. */
  dangerous: (scope: ChannelScope, spaceSlug: unknown) => boolean;
  /** Move one member on one board. Owner only; the caller checked. */
  set: (spaceSlug: string, payload: unknown, ctx: ActionContext) => void;
  /** One attach, input or detach on the video stream (screen-holder.ts). */
  screen: (
    scope: ChannelScope,
    spaceSlug: string,
    request: NonNullable<ReturnType<typeof screenUse>>
  ) => { run: boolean; refusal?: string };
  /** An attach of `kind` that started nothing: give the stream back, unless
   *  this link holds something else since. */
  screenFailed: (scope: ChannelScope, kind: ScreenHold<ChannelScope>['kind']) => void;
};

// ── Vault backups (.specs/authenticator.md "Runner backup") ──
// The owner's phone vault, held runner-wide in `vault-backups/`. Nothing is
// created on disk until the first package arrives.
const authenticatorBackups = new AuthenticatorBackupStore(CONFIG_DIR);

/** The actor and road for an action arriving on this channel. `dangerous` is
 *  whether the channel runs dangerous jobs on the action's board without
 *  the owner's approval per call. */
function channelContext(scope: ChannelScope, dangerous = false): ActionContext {
  return {
    actor: {
      userId: scope.userId,
      name: scope.name || (scope.role === 'owner' ? 'Owner' : 'A member')
    },
    via: 'data-channel',
    role: scope.role,
    dangerous
  };
}

/** libdatachannel takes ICE servers as its own objects, not the browser's
 *  `{ urls, username, credential }`. Packing the credentials into a
 *  `turn:user:pass@host` URL instead looked equivalent and was not: the runner
 *  received the servers, logged them, and then gathered host and srflx only —
 *  it never allocated a relay, because the percent-encoded password in the
 *  userinfo never authenticated. Building the objects leaves nothing to parse
 *  and nothing to encode.
 *
 *  Falls back to STUN when the server sends nothing — an older server, or one
 *  with no TURN credentials configured. STUN alone cannot cross a NAT that maps
 *  per destination, which is why a phone on cellular could not reach a runner at
 *  home, but it still connects everything sharing a network. */
function toRtcIceServers(
  servers?: { urls: string | string[]; username?: string; credential?: string }[]
): (string | IceServer)[] {
  const fallback: (string | IceServer)[] = ['stun:stun.l.google.com:19302'];
  if (!servers?.length) return fallback;

  const out: (string | IceServer)[] = [];
  for (const server of servers) {
    const urls = Array.isArray(server.urls) ? server.urls : [server.urls];
    for (const url of urls) {
      // stun: needs no credentials, so its URL form is unambiguous.
      const turn = /^(turns?):([^:?]+)(?::(\d+))?(?:\?transport=(udp|tcp))?$/.exec(
        url
      );
      if (!turn || !server.username || !server.credential) {
        out.push(url);
        continue;
      }
      const [, scheme, hostname, port, transport] = turn;
      // libjuice speaks TURN over UDP only, and keeps just two TURN servers
      // after shuffling whatever it is handed. Cloudflare offers six endpoints,
      // four of them TCP or TLS, so passing them all through meant the two it
      // kept were both unusable roughly 40% of the time and it allocated no
      // relay at all. The server sends UDP only (iceServers.ts
      // toRunnerIceServers); this keeps a TCP or TLS entry from ever reaching
      // libjuice whatever it is handed.
      if (scheme === 'turns' || transport === 'tcp') continue;
      out.push({
        hostname: hostname!,
        port: Number(port ?? 3478),
        username: server.username,
        password: server.credential,
        // A string literal, not the RelayType member: it is a `const enum`,
        // so it is erased at compile time and has no runtime object to read —
        // `RelayType.TurnUdp` threw, which killed the offer handler before it
        // could answer and made every connection fail, not just the relayed
        // ones. The enum's value is exactly this string.
        relayType: 'TurnUdp' as RelayType
      });
    }
  }
  return out.length > 0 ? out : fallback;
}

/** The owner, for actions that reach the runner with no channel (a gate
 *  opened by the owner's own terminal, a job a session on this runner calls).
 *  The id comes from the runner's pairing token at startup (startDaemon); the
 *  name from the first owner channel the server vouches for. */
let ownerActor: { userId: string; name: string } = {
  userId: '',
  name: 'Owner'
};

/** Null when the server vouched for nothing the runner can act on; the
 *  caller refuses the link. */
function toChannelScope(raw: RunnerScope | undefined): ChannelScope | null {
  const scope = parseVouchedScope(raw);
  if (!scope) return null;
  const { userId, name } = scope;
  if (scope.role === 'owner') {
    if (name) ownerActor = { userId: ownerActor.userId || userId, name };
    // An older server vouches for no id; the owner is still the owner.
    return { role: 'owner', userId: userId || ownerActor.userId, name };
  }
  // A board the server names counts only if this runner is on it: its own
  // half of a board member's way in (shared/vault-core/access.ts `board`).
  const own = new Set(knownBoards(CONFIG_DIR).map((board) => board.id));
  return { ...scope, boardIds: (scope.boardIds ?? []).filter((id) => own.has(id)) };
}

/** Offered for H.264, then replaced by whatever the answer settles on — the
 *  browser numbers the codecs and does not use this one. */
const SIMULATOR_PAYLOAD_TYPE = 96;
/** What `simstream` encodes: High profile. Preferred when the far end offers a
 *  matching packetization-mode=1 type, but not required — browsers key their
 *  decoder off the SPS rather than this. */
const SIMULATOR_PROFILE = 'f4001f';
const SIMULATOR_SSRC = 0x5157_4d31;

type RunnerIceCandidateData = {
  fromSocketId: string;
  candidate: RTCIceCandidateInit;
  // The offer's link id, from a client that tags its candidates. Absent from
  // older clients: then every candidate from the socket is the offer's.
  linkId?: string;
};


type DispatchMessage = {
  type: 'dispatch';
  action: keyof BoardAgentActionMap;
  spaceSlug: string;
  // Stable board id (optional for older clients).
  spaceId?: number;
  payload: unknown;
  requestId: string;
};

type ResultMessage = {
  type: 'result';
  requestId: string;
  result?: unknown;
  error?: string;
  /** A typed reason beside the message, for refusals a client acts on
   *  (RELAY_REFUSES_SECRETS). */
  code?: string;
};

type EventMessage = {
  type: 'event';
  spaceSlug: string;
  /** The space's name as the runner last heard it, for an app that lists
   *  work across boards (Running jobs, Settings → Runners). Absent for a
   *  board it knows no name for, and from older runners. */
  spaceName?: string;
  event: string;
  payload: unknown;
};

/** Ask for the old connection password on the terminal, when - and only when -
 *  there is still a file an older runner locked behind it and a person started
 *  this process (shouldPromptForUnlock); it is the last time. Three attempts,
 *  then carry on: the app is the other way in, and it needs us online. */
async function promptForUnlockOnTty(): Promise<void> {
  const status = credentialStoreStatus();
  // Either sign that an update, not a person, started this process. Both are
  // read every time: the second one records the version as it answers.
  const marked = isRelaunchAfterUpdate();
  const newVersion = isFirstStartOfVersion(CONFIG_DIR, currentVersion());
  const relaunchedAfterUpdate = marked || newVersion;
  if (
    !shouldPromptForUnlock({
      // passwordSupported is true in exactly that case (credentialStoreStatus).
      needsUnlock: status.passwordSupported,
      isTTY: Boolean(process.stdin.isTTY),
      relaunchedAfterUpdate
    })
  ) {
    if (status.passwordSupported && relaunchedAfterUpdate) {
      // announceSecureState prints the problem and the ways to unlock next.
      console.log(
        '\n[secure] First start after an update, so not waiting at this terminal for the connection password. Connecting now.'
      );
    }
    return;
  }

  console.log(`\n${status.problem}`);
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const password = await promptPassword('Connection password: ');
    if (!password) break;
    try {
      unlock(password);
      console.log('Unlocked.\n');
      return;
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
    }
  }
  console.log(
    'Starting with those connections locked. Unlock from Runner Settings → Secrets in the app.\n'
  );
}

/** Print the credential store's state, at startup and on every unlock/lock, so
 *  the runner's console always says why work is or isn't possible. */
function announceSecureState(): void {
  const status = credentialStoreStatus();
  if (status.ready) {
    console.log(
      `[secure] Connections encrypted at rest (${status.keyStore}).`
    );
    return;
  }
  // Deliberately loud and actionable: this is the whole point of refusing the
  // plaintext fallback. The same text reaches the app via secureStatus.
  console.error(`\n[secure] ${status.problem}`);
  if (status.fix) console.error(`${status.fix}\n`);
}

/** Start the runner daemon: Socket.io to the server for signaling, then WebRTC
 *  data channels from UI clients — or, for a runner in socket mode, links
 *  relayed over that same socket. */
export async function startDaemon(config: RunnerConfig): Promise<void> {
  // First, before anything reads `config`: the refresh token comes off the
  // object and lives in the token keeper only (see `tokenKeeper` below). From
  // here on `config` holds nothing a session, a tunnel or the index service
  // must not see.
  const refreshTokenAtStart = takeRefreshToken(config);
  // Here, in the worker: the supervisor sits in spawnSync and can run no timer.
  keepLogLimited(serviceLogFile(CONFIG_DIR));
  watchProcessCount();
  // Once, after an update from a runner that had the desktop view.
  for (const line of removeDesktopViewLeftovers({ runnerDir: CONFIG_DIR })) {
    console.log(`[cleanup] ${line}`);
  }
  console.log(`Connecting to ${config.serverUrl} as "${config.runnerName}"...`);

  // Who owns this runner, from its own pairing token: the server-relayed job
  // and secret calls compare their actor against it (runner-access.ts).
  const ownerUserId = ownerIdFromRunnerToken(config.authToken);
  if (ownerUserId) ownerActor = { ...ownerActor, userId: ownerUserId };

  // ── Member levels (.specs/runner-member-access.md) ──
  // One level per board and member, local to this runner (access.ts,
  // runner-access.ts). The server never sets one. Every check reads this at
  // the moment of use, so a change counts for the member's next message.
  let grants: RunnerGrants = readRunnerGrants(CONFIG_DIR, ownerUserId);
  const levelOn = (scope: ChannelScope, spaceSlug: unknown): ChannelLevel =>
    channelLevel(scope, grants, spaceSlug);
  /** Owner, or a member at Shell on `spaceSlug`: they run dangerous jobs
   *  without asking. Anyone else's call waits for the owner's approval. */
  const dangerousOn = (scope: ChannelScope, spaceSlug: unknown): boolean =>
    runsDangerousJobs(levelOn(scope, spaceSlug));
  /** Owner, or a member with at least `needed` on some board they belong to.
   *  For traffic that names no board. */
  const reaches = (scope: ChannelScope, needed: RunnerAccessLevel): boolean =>
    scope.role === 'owner' ||
    scope.spaceSlugs.some((slug) => levelAtLeast(levelOn(scope, slug), needed));

  // With a TTY, ask here. Under systemd/launchd there is none: connect anyway
  // and let the owner unlock from the app.
  await promptForUnlockOnTty();

  convertVaultFilesAndReport();
  announceSecureState();

  const socket: TypedSocket = io(config.serverUrl, {
    auth: {
      runnerToken: config.authToken
    },
    autoConnect: false
  });
  // What the server supports (serverPeer.ts, .specs/versioning.md
  // "Protocol"): asked on every connect, forgotten on every drop.
  const serverPeer = createServerPeer({
    hello: () =>
      socket
        .timeout(SERVER_HELLO_TIMEOUT_MS)
        .emitWithAck('runner:hello', runnerHello(currentVersion())),
    log: (line) => console.log(line)
  });

  const engines = new Map<string, BoardAgentEngine>();
  // The dev VM (.specs/dev-vm.md): when the runner setting is on (never by
  // default, never off a Mac), every board's sessions run in it, and only
  // what must stay here (sign-ins, the simulator, jobs) runs on this Mac.
  const devVm = daemonDevVm();
  if (devVm) {
    console.log(`[devvm] sessions run in the dev VM (Colima profile "${devVm.vm.profile}")`);
    void devVm.ready().catch((err: unknown) => {
      console.error(`[devvm] not ready: ${err instanceof Error ? err.message : String(err)}`);
    });
  }
  // The ops user (.specs/ops-user.md): when the runner setting is on (never
  // by default), every board's store, jobs and gate are the factiii-ops
  // user's, reached over its socket; nothing falls back to this process.
  const ops = daemonOps();
  if (ops) console.log('[ops] secrets and jobs are served by the ops user');
  // The board MCP's hypervisor tools (session-hypervisor.ts): every board
  // this runner serves, and what the person a session acts for may do on
  // each by hand: the owner everything, a member their level there, read
  // from the grants at each call.
  // Other runners and the desktop app are reached through the server
  // (sessionRelay.ts): over this socket, never a connection of their own.
  // What this runner offers is probed once, for list_runners.
  let offers: RunnerOffers = { os: `${process.platform} ${os.arch()}`, tart: false, simulator: false, gpu: false };
  void probeRunnerOffers().then((probed) => {
    offers = probed;
  });
  const hypervisor: HypervisorHost = {
    runner: config.runnerName,
    owner: () => ({ ...ownerActor, role: 'owner' }),
    boards: () => [...engines.keys()],
    board: (slug) => engines.get(slug)?.hypervisorBoard() ?? null,
    level: (starter, slug) =>
      starter.role === 'owner'
        ? 'owner'
        : grantedLevel(grants, slug, starter.userId),
    offers: () => offers,
    // Files between sessions: the cap, and never the Vault (sessionRelay.ts).
    files: sessionFilesConfig(CONFIG_DIR),
    // Read lazily: Activity, which keeps the setting, is set up below.
    allowRemoteStarts: () => activity.allowRemoteStarts(),
    remote: createRelayRemote(async (req) => {
      if (!socket.connected) {
        return { error: 'This runner is not connected to Factiii right now, so other runners cannot be reached.' };
      }
      // A server without the relay never acks: say so now, not in 60 s.
      if (!serverPeer.has('sessionRelay')) return { error: SERVER_NO_SESSION_RELAY };
      return socket.timeout(RELAY_ACK_TIMEOUT_MS).emitWithAck('runner:session-relay', req);
    })
  };
  // The first AI session after Factiii Desktop's setup (onboarding.ts):
  // started on the owner's profile board as soon as the Desktop asks and the
  // runner is connected (on connect, and when the request file appears).
  const startOnboarding = createOnboardingStarter({
    runnerDir: CONFIG_DIR,
    profileBoard: async () => {
      if (!socket.connected) return null;
      try {
        const reply = await socket
          .timeout(BOARD_NAMES_ACK_TIMEOUT_MS)
          .emitWithAck('runner:profile-board', {});
        return 'error' in reply ? null : { id: reply.id, slug: reply.slug };
      } catch {
        // No answer: an older server, or the socket dropped.
        return null;
      }
    },
    board: (ref) => getEngine(ref.slug, ref.id).hypervisorBoard(),
    owner: () => hypervisor.owner(),
    log: (line) => console.log(line)
  });
  watchOnboardingRequest(CONFIG_DIR, () => void startOnboarding());
  // One always-on service per runner, whichever board's engine is asked.
  const runnerService = runnerServiceHost();
  // The runner's parts, likewise runner-wide; their installs run in this
  // process, in the background.
  // Keep-awake (keepAwake.ts) is the machine's, so runner-wide; health
  // carries it with "Ready to be a server". Automatic mode reads the work
  // below (runnerWork) on its timer, which first fires after everything here
  // is set up. Just before automatic or While plugged in lets go, the server
  // gets a "going to sleep" frame with what this runner was doing
  // (sleepSnapshot), so the apps show it Asleep, not Offline, once the
  // socket drops; a hold taken again says it is awake after all. Not
  // connected then (Wi-Fi gone): no frame, and it shows Offline. On a
  // laptop those two modes also hold the lid closed (lidHold.ts), through
  // the grant Factiii Desktop sets up; with none, caffeinate only. Never on a
  // second runner: disablesleep is machine-wide, and its start would turn off
  // the main runner's hold as "left on with nothing holding it".
  const keepAwake = new KeepAwake(path.join(CONFIG_DIR, 'keepawake.json'), {
    lid:
      process.platform === 'darwin' && !isSecondRunner()
        ? new LidHold({ marker: path.join(CONFIG_DIR, 'lid-hold') })
        : undefined,
    thermal: () => readThermal(),
    work: () => runnerWork(),
    onSleep: (reason) => {
      if (!socket.connected) return;
      console.log(`[keep-awake] Letting the Mac sleep (${reason}); told the server.`);
      socket.emit('runner:going-to-sleep', sleepSnapshot(reason));
    },
    onWake: () => {
      if (socket.connected) socket.emit('runner:awake');
    }
  });
  const runnerParts = createPartsManager(() => serverReadiness(run, keepAwake));
  // The runner's Activity (activity/daemonActivity.ts, .specs/runner.md
  // "Activity"): every piece of AI work registers in its job registry, and a
  // finished one goes to History, purged daily after the owner's setting.
  // Read lazily: the boards, grants and names below are set up after it.
  const ownerPerson = () => personOf({ ...ownerActor, role: 'owner' });
  const activity: ActivityHost = createActivityHost({
    dir: path.join(CONFIG_DIR, 'activity'),
    grants: () => grants,
    owner: () => ownerActor,
    boardName: (slug) => boardName(slug),
    boards: () => engines.entries(),
    ollama: () =>
      readOllamaService(ollamaBaseUrl(), async () =>
        Boolean(await localAiMachine(hostTarget(CONFIG_DIR)).model.resolveBin())
      ),
    // The directory says at once whether other runners may start here.
    onRemoteStartsChanged: () => sessionsReporter.now(),
    onStopped: (job) => {
      // The starter hears it through the server, on every device they have
      // open (`runner:job-stopped` -> `runnerJobStopped`). Offline: the row
      // in History says it.
      const starter = job.startedBy;
      const userId = starter?.userId ?? (ownerUserId ? Number(ownerUserId) : null);
      if (!socket.connected || userId === null || !Number.isFinite(userId)) return;
      if (!serverPeer.has('jobStopped')) return;
      socket.emit('runner:job-stopped', {
        userId,
        jobId: job.id,
        title: job.title,
        stoppedBy: job.stoppedBy ?? 'Someone'
      });
    }
  });
  const stopActivityPurge = activity.startPurge();
  // The server's session directory (.specs/card-sessions.md "Across
  // runners"): this runner's sessions per board, what it offers and the
  // owner's setting; sent on connect, and when it changed.
  const sessionsReporter = createSessionsReporter({
    report: () =>
      sessionsReport(
        hypervisor,
        offers,
        activity.allowRemoteStarts(),
        // Where work runs, so the server keeps its watchers linked (busy).
        activity.registry.running()
      ),
    // A server without the directory has nothing to keep it in.
    send: (report) => {
      if (serverPeer.has('sessionRelay')) socket.emit('runner:sessions', report);
    },
    connected: () => socket.connected
  });
  /** A Vault part's job, with the owner's name where it named the owner. */
  const startVaultJob = (input: JobStart) =>
    activity.start({
      ...input,
      startedBy: input.startedBy?.role === 'owner' ? ownerPerson() : input.startedBy
    });
  // Oakbox > Account > Backend's models, runner-wide like the parts.
  const localAiTags = createLocalAiTags((input) =>
    activity.start({ ...input, startedBy: ownerPerson() })
  );
  // The Vault's embedder (vault/embedder.ts): started on the first call,
  // stopped after ten quiet minutes. The Vault's ingest uses it.
  const embedder = vaultEmbedder(CONFIG_DIR, 10 * 60_000);
  // The models Ask and Categorize run on (vault/askEngines.ts).
  const askEngines = machineAskEngines();
  // Claude's and Codex's sign-ins with no board, for Oakbox (cliSignins.ts):
  // on the host target Ask runs them on, in the runner's one pair of CLI
  // homes, so every board's cached sign-in follows.
  const cliSignins = machineCliSignins(hostTarget(CONFIG_DIR), (cli, signedIn) => {
    for (const engine of engines.values()) engine.signinChanged(cli, signedIn);
  });
  // The Vault, runner-wide too (vault/daemonVault.ts). Who the owner let in
  // goes to the server beside the grants, which vouches only those of them
  // who are in the owner's shared vault on Factiii.
  /** What the server is told: the levels, who is let into Runner, and once
   *  the owner shares something there, the boards whose members may read it. */
  const accessReport = () => ({
    grants,
    vault: vault.members(),
    boards: vault.sharesWithBoards() ? knownBoards(CONFIG_DIR).map((board) => board.id) : []
  });
  const onVaultMembers = () => {
    if (socket.connected) {
      socket.emit('runner:access-state', accessReport());
    }
    // Taken out: a link with nothing else on this runner goes.
    for (const [scope, close] of [...linkClosers]) {
      if (scope.role !== 'owner' && !mayConnect(scope)) close();
    }
  };
  const categorizeEngines = machineCategorizeEngines(askEngines);
  const vaultOptions: DaemonVaultOptions = {
    onEngagementPush: () => findingsJob.pushed(),
    startJob: startVaultJob,
    // The public feed, asked with no token: the same answer for everyone,
    // so asking says nothing of whose runner this is or what they read.
    fetchTagChanges: (after) =>
      createApi({ serverUrl: config.serverUrl }).query('autoTag.changes', { after }),
    // OneDrive is connected on Factiii; the runner borrows a read-only
    // token for the hour and keeps no sign-in (vault/oneDrive.ts).
    fetchOneDriveToken: () =>
      createApi({ serverUrl: config.serverUrl, botToken: config.authToken }).mutation(
        'onedriveEmbed.runnerToken',
        undefined
      )
  };
  // In the AI account (.specs/ai-account.md "Store service") the stores are
  // the store service's, in the protected account, reached over store.sock
  // only; it calls back here for what lives on this side (CLI sign-ins,
  // Activity, the OneDrive token). Otherwise they are this process's.
  const storeService = aiAccountStoreSocket();
  const remoteStores = storeService
    ? remoteDaemonVault({
        ...storeService,
        ownerUserId,
        serverUrl: config.serverUrl,
        reverse: { onMembers: onVaultMembers, askEngines, categorizeEngines, ...vaultOptions }
      })
    : null;
  // The gatekeeper's calendar tool rides with the store tools: both sit
  // behind the person's account, only in the AI account.
  const gatekeeper = remoteStores ? aiAccountGatekeeper() : null;
  const agentStoreTools: AgentStoreCall | undefined = remoteStores
    ? async (tool, args, ctx) =>
        tool === CALENDAR_TOOL && gatekeeper
          ? { text: JSON.stringify(await callGatekeeper(gatekeeper, 'calendar-free', { args, ctx })), isError: false }
          : remoteStores.agent(tool, args, ctx)
    : undefined;
  const vault: Omit<DaemonVault, 'keys' | 'runnerStore'> =
    remoteStores ??
    createDaemonVault(CONFIG_DIR, ownerUserId, onVaultMembers, embedder, askEngines, categorizeEngines, vaultOptions);
  // Findings, a scheduled job on this runner over the owner's viewing data in
  // the Vault (vault/findingsJob.ts): after a push brings rows, and daily.
  // Its row shows in every board's Running jobs, and it is a `findings` job
  // in the runner's Activity: a Vault job, so metadata only.
  let findingsActivity: ReturnType<ActivityHost['start']> | null = null;
  const findingsJob = new FindingsJob({
    run: () => vault.findings(),
    onActivity: ({ state, detail }) => {
      for (const engine of engines.values()) {
        if (state) engine.activity.set('findings', state, 'Findings', detail);
        else engine.activity.clear('findings');
      }
      if (state === 'working') {
        findingsActivity ??= activity.start({ type: 'findings', vault: true, startedBy: null });
      } else if (findingsActivity) {
        findingsActivity.end(state === 'error' ? 'failed' : 'done');
        findingsActivity = null;
      }
    }
  });
  findingsJob.start();
  // Board events fan out only to channels scoped to that board, so a shared
  // member never receives another board's activity.
  const channelScopes = new Map<Wire, ChannelScope>();
  /** What each link's app said it supports (`client-hello`, .specs/
   *  versioning.md "Protocol"). Absent: an app from before the handshake. */
  const clientHellos = new WeakMap<Wire, ProtocolHello>();
  /** Each open link's opaque id, transport and when it opened, for the
   *  owner's Remote connections (runnerConnections.ts). Set and cleared with
   *  channelScopes. */
  const linkInfo = new Map<
    Wire,
    { id: string; transport: ChannelTransport; connectedAt: number }
  >();
  /** How to end each open link, by its scope object. A member with no level
   *  left on any board is cut off at once, not at their next reload. */
  const linkClosers = new Map<ChannelScope, () => void>();
  /** A member with no level on any board the server named gets no link at
   *  all: the server should not have relayed it, and the runner does not rely
   *  on that. */
  // The Vault mailbox of secure chat (mail/daemonMail.ts), runner-wide too.
  // When it takes mail the server is asked to wake the owner's devices: no
  // content, no sender.
  const mail = createDaemonMail(CONFIG_DIR, ownerUserId, {
    wake: (push, unread) => {
      if (socket.connected) socket.emit('runner:mail-wake', { push, unread });
    }
  });
  /** A link for a board or Runner, not only for mail. */
  const reachesMore = (scope: ChannelScope): boolean =>
    reaches(scope, 'jobs') ||
    (scope.role === 'member' && scope.vault === true && vault.isMember(scope.userId)) ||
    // A public profile board's reader (vault-core/access.ts).
    (scope.role === 'member' && scope.vaultPublic === true && vault.isMember(PUBLIC_VAULT_MEMBER)) ||
    // A member of a board this runner is on, once the owner shares
    // something in Runner: they read that and nothing else.
    (scope.role === 'member' && (scope.boardIds?.length ?? 0) > 0 && vault.sharesWithBoards());
  /** Someone in a secure chat with the owner who comes only to deliver mail
   *  to the Vault mailbox. Admitted while the owner has delivery on. */
  const mailOnly = (scope: ChannelScope): boolean => isMailOnly(scope, reachesMore(scope));
  const mayConnect = (scope: ChannelScope): boolean =>
    reachesMore(scope) || (mailOnly(scope) && mail.enabled());
  /** Mail-only links are capped, in all and per person (SECURE_VAULT_LIMITS):
   *  anyone in a chat with the owner may open one. */
  const mailLinkOk = (scope: ChannelScope): boolean =>
    !mailOnly(scope) ||
    mailLinkAllowed(
      [...channelScopes.values()].filter((open) => mailOnly(open)),
      scope.userId
    );
  void vault.load().catch((err: unknown) => {
    console.error(`[vault] could not read who is let in: ${err instanceof Error ? err.message : String(err)}`);
  });

  /** One engine serves a space, but a track belongs to one peer, so frames fan
   *  out here. One peer gets them: the holder of the stream. The holder needs
   *  the Jobs level, and a second viewer gets no frames at all
   *  (screen-holder.ts). */
  type SimulatorSink = VideoSink<ChannelScope> & {
    track: Track;
    packetizer: H264Packetizer;
  };
  const simulatorSinks = new Set<SimulatorSink>();
  let warnedNoSink = false;

  // ── Who has the video stream (screen-holder.ts) ──
  // One holder for the machine: there is one encoder, and each peer has one
  // video track, which the simulator and the browser panel share.
  let screenHold: ScreenHold<ChannelScope> | null = null;

  /** Tell every channel that may watch who has the stream. A channel is told
   *  whether the holder is its own link, never which board they are on. */
  const tellScreenHolder = () => {
    for (const [dc, scope] of channelScopes) {
      if (!reaches(scope, 'jobs')) continue;
      const frame = JSON.stringify({
        type: 'runner-screen-holder',
        holder: screenHolderView(screenHold, scope)
      });
      for (const part of chunkWire(frame)) {
        try {
          dc.sendMessage(part);
        } catch {
          // peer may have disconnected
        }
      }
    }
  };

  /** End the hold and stop its capture, so the next person can attach. */
  const releaseScreen = () => {
    const hold = screenHold;
    if (!hold) return;
    screenHold = null;
    engines.get(hold.spaceSlug)?.stopVideo();
    tellScreenHolder();
  };

  /** The hold ends with the holder's link, and with their Jobs level. */
  const releaseScreenIfGone = (gone?: ChannelScope) => {
    if (!screenHold) return;
    const lost = !rawUseAllowed(
      levelOn(screenHold.link, screenHold.spaceSlug),
      'video'
    );
    if (screenHold.link === gone || lost) releaseScreen();
  };

  /** One access unit to the holder's track, while they hold `kind` and still
   *  have the level for it. True when the track took it. */
  const sendVideoFrame = (
    kind: ScreenHold<ChannelScope>['kind'],
    accessUnit: Uint8Array,
    capturedAt: number
  ): boolean => {
    if (!simulatorSinks.size) {
      if (!warnedNoSink) {
        warnedNoSink = true;
        console.log('[simulator] frames produced but no track is registered');
      }
      return false;
    }
    if (!screenHold || screenHold.kind !== kind) return false;
    // Read again per frame: the level may have gone since the attach.
    if (
      !rawUseAllowed(levelOn(screenHold.link, screenHold.spaceSlug), 'video')
    ) {
      return false;
    }
    return sendFrameToHolder(
      simulatorSinks,
      screenHold.link,
      accessUnit,
      capturedAt
    );
  };

  const sendSimulatorFrame = (accessUnit: Uint8Array, capturedAt: number) => {
    sendVideoFrame('simulator', accessUnit, capturedAt);
  };
  /** A browser tab's frames (.specs/browser-panel.md): the same track, and
   *  only while the holder has the browser up. */
  const sendBrowserFrame = (accessUnit: Uint8Array, capturedAt: number) => {
    sendVideoFrame('browser', accessUnit, capturedAt);
  };
  // terminal sessions are per-channel: terminal output is not multi-device sync.
  const terminalByChannel = new WeakMap<Wire, TerminalManager>();

  // The owner's Remote connections (runnerConnections.ts): every open link,
  // every board's terminals, the embedder, the machine's services. Read at
  // each ask; nothing here is kept for it but the link ids above.
  const runnerConnections = createRunnerConnections({
    ownerUserId,
    links: () =>
      [...channelScopes].flatMap(([dc, scope]) => {
        const info = linkInfo.get(dc);
        if (!info) return [];
        return [
          {
            ...info,
            scope,
            terminals: terminalByChannel.get(dc)?.openCount ?? 0
          }
        ];
      }),
    boards: () => engines.entries(),
    embedder,
    vaultIngest: () => vault.ingest(),
    services: () => runningServices(run),
    run
  });

  // Look up a card's exec target, but only across boards this channel has the
  // Shell level on - so a member can't attach a shell to a board where
  // the owner gave them less, or to another board's workspace.
  const findCardTargetInScope = (
    scope: ChannelScope,
    postId: string
  ): ExecTarget | null => {
    for (const [spaceSlug, engine] of engines) {
      if (!rawUseAllowed(levelOn(scope, spaceSlug), 'terminal')) continue;
      const target = engine.getCardTarget(postId);
      if (target) return target;
    }
    return null;
  };

  // The card's agent cwd (its worktree), scoped like the session
  // lookup, so the terminal cds to where a --resume can find the CLI thread.
  const findCardWorkdirInScope = (
    scope: ChannelScope,
    postId: string
  ): string | null => {
    for (const [spaceSlug, engine] of engines) {
      if (!rawUseAllowed(levelOn(scope, spaceSlug), 'terminal')) continue;
      const wd = engine.getCardWorkspacePath(postId);
      if (wd) return wd;
    }
    return null;
  };

  // The Codex access of the board a card's tab belongs to, scoped like the
  // two above. Standard when no board in scope has the card.
  const findCodexAccessInScope = (
    scope: ChannelScope,
    postId: string
  ): CodexAccess => {
    for (const [spaceSlug, engine] of engines) {
      if (!rawUseAllowed(levelOn(scope, spaceSlug), 'terminal')) continue;
      if (engine.getCardTarget(postId)) return engine.codexAccess();
    }
    return CODEX_ACCESS_DEFAULT;
  };

  // The default for a new terminal of the board a session belongs to,
  // scoped like the lookups above. None when no board in scope has it.
  const findTerminalDefaultInScope = (
    scope: ChannelScope,
    postId: string
  ): ReturnType<BoardAgentEngine['terminalDefault']> | null => {
    for (const [spaceSlug, engine] of engines) {
      if (!rawUseAllowed(levelOn(scope, spaceSlug), 'terminal')) continue;
      if (engine.getCardTarget(postId)) return engine.terminalDefault(postId);
    }
    return null;
  };

  // Who holds the session, for its Claude's launch flags. A tab with no
  // session record (the board's terminal) is held by whoever opened it.
  const holderRoleInScope = (scope: ChannelScope, postId: string) => {
    for (const engine of engines.values()) {
      if (engine.getCardTarget(postId)) {
        return engine.sessionStarter(postId)?.role ?? scope.role;
      }
    }
    return scope.role;
  };

  // Whether the session's chat holds its Claude conversation, so a tab
  // created now boots to its shell (chatRun.ts claimTab).
  const chatClaimsTabInScope = (
    scope: ChannelScope,
    postId: string
  ): boolean => {
    for (const [spaceSlug, engine] of engines) {
      if (!rawUseAllowed(levelOn(scope, spaceSlug), 'terminal')) continue;
      if (engine.getCardTarget(postId)) return engine.chatClaimsTab(postId);
    }
    return false;
  };

  // Runner-wide messages (e.g. self-update status) — every channel that has a
  // level somewhere, no board.
  const broadcastToAll = (msg: string) => {
    const frames = chunkWire(msg);
    for (const [dc, scope] of channelScopes) {
      if (!reaches(scope, 'jobs')) continue;
      for (const frame of frames) {
        try {
          dc.sendMessage(frame);
        } catch {
          // peer may have disconnected
        }
      }
    }
  };

  // Phases that end a run for the user: finished, or parked waiting on them.
  // The server turns these into a push when nobody has the card open.
  const END_PHASES = new Set<RunnerSessionEndPhase>([
    'complete',
    'done',
    'error',
    'awaiting-input',
    'bare-review'
  ]);


  // postId → last phase seen; only a CHANGE into an end phase is a finish.
  // The first summary reads as state, so a restart doesn't buzz about old news.
  const lastPhase = new Map<string, string>();

  // postId → last agent state seen, under the same first-sighting rule. A
  // terminal holds `bare-active` for its whole life, so its phase never
  // marks the moment its agent stops — this map is what does.
  const lastAgentState = new Map<string, AgentState | undefined>();

  /** The end phase this summary just crossed into, or null if nothing settled.
   *  Both maps are written on every summary, including the ones that report
   *  nothing, so "changed" keeps meaning changed-since-the-last-summary. */
  const settledEndPhase = (
    postId: string,
    s: Partial<CardAISessionSummary>
  ): RunnerSessionEndPhase | null => {
    const phase = s.phase ?? '';
    const previousPhase = lastPhase.get(postId);
    lastPhase.set(postId, phase);

    const previousState = lastAgentState.get(postId);
    lastAgentState.set(postId, s.agentState);

    if (
      previousPhase !== undefined &&
      previousPhase !== phase &&
      END_PHASES.has(phase as RunnerSessionEndPhase)
    ) {
      return phase as RunnerSessionEndPhase;
    }
    // Teardown emits a summary with no phase and no agent state, which resets
    // both maps — so a terminal killed mid-run stays silent, and a later
    // session on the same postId starts its own story.
    return agentSettledPhase(previousState, s.agentState);
  };

  // Shared-runner job calls running now, across boards (onJobState /
  // onJobEnd), for automatic keep-awake. A call waiting on a person is not
  // work.
  const runningJobCalls = new Set<string>();

  /** The runner's work right now, the one "busy" that automatic keep-awake,
   *  the automatic update and the sleep snapshot read: everything running in
   *  the Activity registry (sessions with a live turn as `coding`, and Ask,
   *  Categorize, Findings, a model pull, an `aiPrompt`...), plus the non-AI
   *  work it does not hold, the Running jobs rows (deploys, installs,
   *  indexing) and the job calls running. A plain shell with no AI in it is
   *  not counted. */
  const runnerWork = (): { sessions: number; jobs: number } => {
    let other = runningJobCalls.size;
    for (const engine of engines.values()) {
      other += engine.activity.list().filter((a) => a.state === 'working').length;
    }
    return workFromActivity(activity.registry.running(), other);
  };

  // postId → the board and title its last summary named, and when, for the
  // "going to sleep" snapshot. Its phase and agent state are the maps above.
  const sessionSeen = new Map<
    string,
    { spaceSlug: string; title: string; at: number }
  >();

  /** What the server keeps while this runner sleeps: its sessions (newest
   *  first; titles and states only), jobs, when it last had work, and its
   *  power. A terminal torn down (no phase, no agent state) is left out. */
  const sleepSnapshot = (
    reason: RunnerSleepSnapshot['reason']
  ): RunnerSleepSnapshot => {
    const sessions = [...sessionSeen]
      .flatMap(([postId, seen]) => {
        const phase = lastPhase.get(postId) ?? '';
        const agentState = lastAgentState.get(postId) ?? null;
        if (!phase && !agentState) return [];
        return [
          {
            spaceSlug: seen.spaceSlug.slice(0, 128),
            postId: postId.slice(0, 64),
            title: seen.title.slice(0, 200),
            phase: phase.slice(0, 32),
            agentState,
            at: seen.at
          }
        ];
      })
      .sort((a, b) => b.at - a.at)
      .slice(0, RUNNER_SLEEP_MAX_SESSIONS);
    return {
      reason,
      version: currentVersion().slice(0, 32),
      sessions,
      jobs: runnerWork().jobs,
      lastWorkAt: keepAwake.lastWork(),
      battery: keepAwake.power(),
      keepAwake: keepAwake.state().ac ? 'ac' : 'auto'
    };
  };

  const reportSettledSession = (spaceSlug: string, payload: unknown): void => {
    const s = payload as Partial<CardAISessionSummary> | null;
    if (!s || typeof s.postId !== 'string') return;
    sessionSeen.set(s.postId, {
      spaceSlug,
      title: s.taskTitle || 'Card',
      at: Date.now()
    });
    const phase = settledEndPhase(s.postId, s);
    if (!phase) return;
    try {
      socket.emit('runnerSessionFinished', {
        spaceSlug,
        postId: s.postId,
        taskTitle: s.taskTitle || 'Card',
        phase
      });
    } catch {
      // Offline runner: the job still finished locally, the phone just misses
      // this one. Nothing to retry against.
    }
  };

  // Board event — only channels with a level on this board receive it.
  // A function: what each channel gets, when it differs (a session summary
  // with messages held for that person, withHolder).
  const broadcastToBoard = (
    spaceSlug: string,
    msg: string | ((scope: ChannelScope) => string)
  ) => {
    const framesOf = new Map<string, string[]>();
    for (const [dc, scope] of channelScopes) {
      if (levelOn(scope, spaceSlug) === 'none') continue;
      const text = typeof msg === 'string' ? msg : msg(scope);
      const frames = framesOf.get(text) ?? chunkWire(text);
      framesOf.set(text, frames);
      for (const frame of frames) {
        try {
          dc.sendMessage(frame);
        } catch {
          // peer may have disconnected
        }
      }
    }
  };

  // What the runner knows of each board (spaces.json), held here because
  // every event frame reads it. Refreshed whenever seeBoard records a change.
  let boards = knownBoards(CONFIG_DIR);
  const boardOf = (slug: string) =>
    boards.find((b) => b.slug === slug) ?? boards.find((b) => b.was?.includes(slug));
  /** How the runner names a board to a person: its space name, slug after. */
  const boardName = (slug: string): string => boardLabel(boardOf(slug), slug);
  /** The slug the server knows a board by today. An engine keeps the slug it
   *  was made with, and that is a former one after a rename. */
  const liveSlug = (slug: string): string => boardOf(slug)?.slug ?? slug;

  /** Ask the server for the id, slug and name of every board this runner
   *  keeps (`runner:board-names`). A board renamed while the runner was away
   *  comes back under its new slug and moves like any rename. A server too
   *  old to answer leaves things as they are. */
  async function askBoardNames(): Promise<void> {
    const spaceSlugs = [...new Set([...listConfiguredSlugs(), ...boards.map((b) => b.slug)])];
    if (!spaceSlugs.length || !socket.connected) return;
    try {
      const reply = await socket
        .timeout(BOARD_NAMES_ACK_TIMEOUT_MS)
        .emitWithAck('runner:board-names', { spaceIds: boards.map((b) => b.id), spaceSlugs });
      if ('error' in reply) return;
      for (const board of reply.boards) seeBoard(board.id, board.slug, board.name);
    } catch {
      // No answer: an older server. The id on the next message still finds
      // a renamed board.
    }
  }

  /** A message named board `spaceId` as `spaceSlug`. When that is a new slug
   *  for a board this runner knows, its folder has moved (boardRegistry.ts);
   *  move its member levels with it and tell the server, which checks them. */
  function seeBoard(spaceId: number | undefined, spaceSlug: string, spaceName?: string): void {
    if (spaceId === undefined) return;
    // Most messages name a board exactly as it is already known: nothing to
    // write, and no file read on every dispatch.
    const known = boards.find((b) => b.id === spaceId);
    if (known?.slug === spaceSlug && (!spaceName?.trim() || known.name === spaceName.trim())) return;
    const renamed = noteBoard(CONFIG_DIR, spaceId, spaceSlug, spaceName);
    boards = knownBoards(CONFIG_DIR);
    if (!renamed) return;
    console.log(
      `[boards] ${boardName(spaceSlug)} was ${renamed.from}. Its folder and member levels moved with it.`
    );
    const nextGrants = rekeyBoard(grants, renamed);
    if (!ownerUserId || nextGrants === grants) return;
    writeRunnerGrants(CONFIG_DIR, ownerUserId, nextGrants);
    grants = nextGrants;
    if (socket.connected) socket.emit('runner:access-state', accessReport());
  }

  function getEngine(spaceSlug: string, spaceId?: number): BoardAgentEngine {
    seeBoard(spaceId, spaceSlug);
    let engine = engines.get(spaceSlug);
    if (!engine) {
      const send = (event: string, data: unknown) => {
        const msg: EventMessage = {
          type: 'event',
          spaceSlug,
          // Read per frame: a rename names the board anew at once.
          spaceName: boardOf(spaceSlug)?.name,
          event,
          payload: data
        };
        if (event.endsWith(':session-update')) {
          broadcastToBoard(spaceSlug, (scope) =>
            JSON.stringify({
              ...msg,
              payload: withHolder(data, engines.get(spaceSlug), scope)
            })
          );
          reportSettledSession(spaceSlug, data);
          activity.syncSessions();
        } else {
          broadcastToBoard(spaceSlug, JSON.stringify(msg));
        }
      };

      engine = new BoardAgentEngine({
        // Shipped as source and compiled per host: the private frameworks the
        // simulator helpers bind to move between Xcode versions.
        nativeDir: path.join(__dirname, '..', 'native'),
        runnerService,
        runnerParts,
        spaceSlug,
        // Stable board id, carried so a slug rename doesn't lose the board's
        // identity. Sessions get it as FACTIII_SPACE_ID, which the CLI looks
        // up for the board's slug and name now. An engine built at startup
        // has no message to take it from, so it comes from spaces.json.
        spaceId: spaceId ?? boards.find((b) => b.slug === spaceSlug)?.id,
        emitter: createEventSink(send, spaceSlug),
        // One CLI home for every board: a sign-in or sign-out on this board
        // is the other boards' too.
        onSigninChanged: (cli, signedIn) => {
          for (const [slug, other] of engines) {
            if (slug !== spaceSlug) other.signinChanged(cli, signedIn);
          }
        },
        onSimulatorFrame: sendSimulatorFrame,
        onBrowserFrame: sendBrowserFrame,
        // One encoder for the machine. Every peer has a single video track, so
        // a second space attaching would put two H.264 streams on it —
        // different SPS, independent sequence numbers and timestamps — and
        // neither would decode.
        onSimulatorAttach: () => {
          for (const [slug, other] of engines) {
            if (slug !== spaceSlug) other.stopVideo();
          }
        },
        // Re-report connection facts after any config write so the UI badges
        // update when a token is added or cleared.
        configProvider: {
          ...localConfigProvider,
          writeConfig(slug, cfg) {
            localConfigProvider.writeConfig(slug, cfg);
            reportConnections();
          },
        },
        // Read at each use: the token is refreshed while the engine lives. No
        // session gets a copy: the board MCP is relayed by the engine over the
        // secrets socket.
        runnerToken: () => config.authToken,
        // What a tunnel's frpc is given instead (runnerToken.ts
        // tunnelCredential): a frp-only credential the server mints.
        tunnelCredential: () =>
          tunnelCredential({
            connected: () => socket.connected,
            serverLacks: () => serverPeer.lacks('tunnelToken'),
            ask: () =>
              socket
                .timeout(RUNNER_TUNNEL_TOKEN_ACK_TIMEOUT_MS)
                .emitWithAck('runner:tunnel-token', {}),
            accessToken: () => config.authToken
          }),
        // Board MCP is server-hosted: the engine's relay posts to this base URL.
        serverUrl: config.serverUrl,
        // Disconnecting GitHub revokes the token at GitHub through the server,
        // which holds the OAuth App secret. The access token is read at the
        // call, as above.
        revokeGithubToken: (token) =>
          revokeGithubTokenViaServer(config.serverUrl, config.authToken, token),
        // Shared-runner jobs report to the server, which relays to the caller
        // and buffers the log. Offline: the call still runs, and its state
        // stays readable through jobStatus.
        onJobLog: (callId, seq, text) => {
          if (socket.connected) socket.emit('runner:job-log', { callId, seq, text });
        },
        // Phases of a call the server relayed, so its row can say "waiting
        // for approval". Calls from a channel or a session here have no row.
        // A wait on a target carries who holds it, for the caller's line.
        onJobState: (callId, state, via, wait) => {
          if (state === 'running') runningJobCalls.add(callId);
          else runningJobCalls.delete(callId);
          if (via === 'api' && socket.connected) {
            socket.emit('runner:job-state', wait ? { callId, state, wait } : { callId, state });
          }
        },
        onJobEnd: (callId, state, exitCode) => {
          runningJobCalls.delete(callId);
          // The audit log's head goes along, so the server holds a record
          // of the log this machine cannot rewrite. A head that cannot be
          // read sends the end without one.
          void getEngine(spaceSlug)
            .auditHead()
            .catch(() => undefined)
            .then((audit) => {
              if (socket.connected) {
                socket.emit('runner:job-end', { callId, state, exitCode, audit });
              }
            });
        },
        // A session on this runner that calls a job acts as the owner.
        ownerActor: () => ownerActor,
        hypervisor,
        storeTools: agentStoreTools,
        sessionTarget: devVm?.sessionTarget(safeSlug(spaceSlug)),
        opsLink: ops?.linkFor(safeSlug(spaceSlug)),
        // Only this id may approve a member's dangerous job call.
        runnerOwnerId: ownerUserId,
        // A member's dangerous job call waits on the owner: ask the server
        // to push the owner. An older server ignores it; the call still
        // waits, then ends denied.
        onDangerousApproval: (request) => {
          if (!socket.connected) return;
          // The slug the server knows the board by now: this engine may be
          // one from before a rename, and the server finds the board by it.
          socket.emit('runner:dangerous-approval', {
            spaceSlug: liveSlug(spaceSlug),
            requestId: request.id,
            actor: request.caller,
            job: request.job
          });
        },
        // Only a board with a member on it asks the server to push
        // approvers: without one no member calls jobs, and the owner sees
        // the prompt in the app.
        onGateOpen: (request) => {
          // Member levels move to the new slug on a rename (seeBoard).
          const live = liveSlug(spaceSlug);
          if (!Object.hasOwn(grants, live) || !socket.connected) return;
          socket.emit('runner:gate-open', {
            spaceSlug: live,
            requestId: request.id,
            actor: request.caller ?? ownerActor,
            job: request.job ?? null,
            keys: request.keys,
            inbox: Boolean(request.inbox)
          });
        }
      });
      engines.set(spaceSlug, engine);
      // First touch after (re)start: reattach the workspace and rehydrate
      // in-flight cards. Fire-and-forget, so dispatch isn't blocked on it.
      void engine.reattachAndHydrate();
    }
    return engine;
  }

  // Build every space's engine at startup so interrupted card work resumes
  // without waiting for a client (see reattachAndHydrate). Boards with
  // sessions count too: a Chat-only board has no settings file.
  for (const slug of new Set([...listConfiguredSlugs(), ...listSessionSlugs()])) {
    getEngine(slug);
  }

  // Report which private connections exist here - the fact only, never the
  // token. Best-effort: a dropped report self-heals on the next connect.
  const reportConnections = (): void => {
    void getConfiguredConnections()
      .then((connections) => socket.emit('runnerConnections', { connections }))
      .catch(() => {
        // socket not ready, or a probe failed — the next connect handler
        // re-reports
      });
  };

  // The runner's Git connections (gitConnections.ts): Status > Git, and the
  // move of every board's own GitHub token into them, at every start (it
  // does nothing once done). The boards' engines read the result at once:
  // readConfig resolves a board's token from the root on every call.
  const gitConnections = createGitConnectionsHost({
    boards: boardFiles,
    revokeToken: (token) =>
      revokeGithubTokenViaServer(config.serverUrl, config.authToken, token),
    onChanged: reportConnections
  });
  void reconcileGitConnections(boardFiles)
    .then(({ moved, merged, cleaned }) => {
      if (moved || merged) {
        console.log(
          `[git] ${moved} board${moved === 1 ? '' : 's'} moved to the runner's Git connections${
            merged ? `, ${merged} merged` : ''
          }`
        );
        reportConnections();
      }
      if (cleaned) {
        console.log(
          `[git] old GitHub token deleted from ${cleaned} board${cleaned === 1 ? '' : 's'} on a verified Git connection`
        );
      }
    })
    .catch((err: unknown) => {
      // Locked or offline: every board still reads its own token, and the
      // next start tries again.
      console.error(
        `[git] Could not move boards to the runner's Git connections: ${
          err instanceof Error ? err.message : String(err)
        }`
      );
    });

  // Push the credential-store state to every open panel: unlocking from one
  // device must light up the others rather than leave them on a stale padlock.
  const broadcastSecure = (status: SecureStoreStatus): void => {
    broadcastToAll(JSON.stringify({ type: 'runner-secure', status }));
    reportConnections();
  };

  // Started with connections locked. The unlock comes from the app (handled
  // in this process) or from `factiii-runner password` (another process, which
  // rewrites the files on disk and cannot tell us), so watch for the files
  // becoming readable rather than for either event: say so on the console,
  // and tell every open client. The watch ends with the lock.
  if (credentialStoreStatus().passwordSupported) {
    watchForUnlock(
      () => credentialStoreStatus().passwordSupported,
      () => {
        announceSecureState();
        broadcastSecure(credentialStoreStatus());
      },
      EXTERNAL_UNLOCK_POLL_MS
    );
  }

  /** Give one member a level on one board, audit it there, and cut that
   *  member off anything they lose: their open terminals, the AI sessions
   *  they started there and the video stream go now, not at reconnect. Only
   *  that member on that board moves. */
  const setGrant = (
    spaceSlug: string,
    payload: unknown,
    ctx: ActionContext
  ): void => {
    if (!ownerUserId) {
      throw new Error(
        'This runner does not know its owner, so it cannot give access. Pair it again with "factiii-runner connect".'
      );
    }
    const change = (payload ?? {}) as {
      userId?: unknown;
      level?: unknown;
    };
    const userId = typeof change.userId === 'string' ? change.userId : '';
    // An app from before the three levels sends api, terminals or screens,
    // each read as its new level.
    const level = parseKnownAccessLevel(change.level);
    // An older app sends the two switches, or (before 2026-11) the Dangerous
    // jobs permission alone. Neither names a level, so nothing changes.
    if (!userId || !level || typeof spaceSlug !== 'string' || !spaceSlug) {
      throw new Error(
        'This runner gives access one member at a time, by level. Update the app to change it.'
      );
    }
    if (userId === ownerUserId) {
      throw new Error('The owner of this runner already has everything.');
    }
    applyLevel(ownerUserId, spaceSlug, userId, level, ctx);
  };

  /** The change itself, for the owner's call above and for the server's word
   *  that a member left the board (`runner:member-removed`), whose audit line
   *  ends in `why`. */
  const applyLevel = (
    owner: string,
    spaceSlug: string,
    userId: string,
    level: RunnerAccessLevel,
    ctx: ActionContext,
    why = ''
  ): void => {
    const before = grantedLevel(grants, spaceSlug, userId);
    if (before === level) return;
    const next = withGrant(grants, spaceSlug, userId, level);
    writeRunnerGrants(CONFIG_DIR, owner, next);
    grants = next;
    // The server refuses a job call and a link early by this; the runner
    // still checks on its own (relayedCallRefusal, channelLevel).
    if (socket.connected) socket.emit('runner:access-state', accessReport());
    const detail = `user ${userId} on ${boardName(spaceSlug)}: ${before} -> ${level}${why}`;
    const cuts = levelChangeCuts(before, level);
    // Below Shell, every AI session they started on this board stops too (a
    // shell as the runner user each). No engine yet: nothing of theirs runs.
    // The audit line names what stopped, so it waits for the stop.
    const stopping =
      cuts.shells && engines.has(spaceSlug)
        ? getEngine(spaceSlug)
            .stopMemberSessions(userId)
            .catch((err: unknown) => {
              console.error(`[access] Could not stop sessions of user ${userId}:`, err);
              return [] as string[];
            })
        : Promise.resolve([] as string[]);
    void stopping.then((stopped) => {
      const line = stopped.length
        ? `${detail}; stopped ${stopped.length} session${stopped.length === 1 ? '' : 's'}: ${stopped.join(', ')}`
        : detail;
      console.log(`[access] ${line}.`);
      return getEngine(spaceSlug).auditRunnerEvent('shared-change', line, ctx);
    });

    for (const [dc, scope] of channelScopes) {
      if (scope.role === 'owner' || scope.userId !== userId) continue;
      // A terminal names no board once it is open, so a member who lost the
      // Shell level here loses every terminal on this link. One on a board
      // where they still have the level can be opened again.
      if (cuts.shells) {
        terminalByChannel.get(dc)?.destroyAll();
      }
    }
    tellMemberAccess(userId, spaceSlug);
    // The video stream needs Jobs: Shell -> Jobs keeps it, None takes it.
    if (cuts.stream) releaseScreenIfGone();
    // No level left on any board: the link itself goes.
    for (const [scope, close] of [...linkClosers]) {
      if (scope.role !== 'owner' && scope.userId === userId && !mayConnect(scope)) {
        close();
      }
    }
    // Someone who just got Jobs learns who has the stream.
    tellScreenHolder();
  };

  /** The member's app learns its new access on this board without asking. */
  const tellMemberAccess = (userId: string, spaceSlug: string): void => {
    for (const [dc, scope] of channelScopes) {
      if (scope.role === 'owner' || scope.userId !== userId) continue;
      const frame = JSON.stringify({
        type: 'event',
        spaceSlug,
        event: `board-agent:${spaceSlug}:runner-access`,
        payload: accessState(scope, spaceSlug)
      });
      for (const part of chunkWire(frame)) {
        try {
          dc.sendMessage(part);
        } catch {
          // peer may have disconnected
        }
      }
    }
  };

  const accessState = (
    scope: ChannelScope,
    spaceSlug: string
  ): RunnerAccessState => {
    if (scope.role !== 'owner') {
      const level = levelOn(scope, spaceSlug);
      return { level: level === 'owner' ? 'none' : level, grants: {} };
    }
    return {
      level: 'shell',
      grants: Object.hasOwn(grants, spaceSlug) ? { ...grants[spaceSlug] } : {}
    };
  };

  const channelAccess: ChannelAccess = {
    level: levelOn,
    state: accessState,
    dangerous: dangerousOn,
    set: setGrant,
    screen: (scope, spaceSlug, request) => {
      const decision = decideScreenUse(screenHold, {
        link: scope,
        userId: scope.userId,
        name: scope.name || (scope.role === 'owner' ? 'The owner' : 'A member'),
        spaceSlug,
        ...request,
        hasVideo: [...simulatorSinks].some(
          (sink) => sink.link === scope && sink.track.isOpen()
        )
      });
      const changed =
        decision.holder?.link !== screenHold?.link ||
        decision.holder?.kind !== screenHold?.kind;
      screenHold = decision.holder;
      if (changed) tellScreenHolder();
      return { run: decision.run, refusal: decision.refusal };
    },
    screenFailed: (scope, kind) => {
      // The answer can come after the same link attached the simulator: a
      // failed desktop attach must not take that hold away.
      if (screenHold?.link === scope && screenHold.kind === kind) {
        releaseScreen();
      }
    }
  };

  // ── Shared runner: server-relayed jobs, inbox, audit ──
  // The server checked board membership (and ownership, for the audit read)
  // before sending any of these; `actor` is what it vouches for. The runner
  // still refuses a space it does not serve, so a slug can never conjure an
  // engine, and a job is still a name resolved against the default branch.

  const knownEngine = (spaceSlug: string, spaceId?: number): BoardAgentEngine => {
    // First, so a board renamed while this runner was offline is found
    // under its new slug.
    seeBoard(spaceId, spaceSlug);
    // A board open here counts too: a Chat-only board has no saved settings
    // (github.json) yet, but its sessions are in this runner's report.
    if (!engines.has(spaceSlug) && !listConfiguredSlugs().includes(spaceSlug)) {
      throw new Error(RUNNER_NOT_SERVED_SPACE);
    }
    return getEngine(spaceSlug, spaceId);
  };
  /** The actor on an event whose declared shape does not carry one yet
   *  (recipient, audit read). Missing = no actor, which fails closed. */
  const relayedActor = (data: object): { userId: string } | undefined => {
    const actor = (data as { actor?: { userId?: unknown } }).actor;
    return actor && actor.userId !== undefined
      ? { userId: String(actor.userId) }
      : undefined;
  };
  /** Below the Jobs level on that board = owner only; the audit log is always
   *  owner only. Throws the refusal, so every handler's catch acks it. */
  const assertRelayed = (
    call: RelayedCall,
    spaceSlug: string,
    actor: { userId: string } | undefined
  ): void => {
    const refused = relayedCallRefusal({
      call,
      grants,
      spaceSlug,
      ownerUserId,
      actorUserId: String(actor?.userId ?? '')
    });
    if (refused) throw new Error(refused);
  };
  const ackError = (err: unknown) => ({
    error: err instanceof Error ? err.message : String(err)
  });
  /** `spaceSlug` names the board a job call runs on, for the member's level
   *  there (Shell runs a dangerous job at once); without it a member's
   *  dangerous job call waits for the owner. */
  const apiContext = (
    actor: { userId: string; name: string },
    spaceSlug?: string
  ): ActionContext => ({
    actor: { userId: String(actor.userId), name: actor.name },
    via: 'api',
    role:
      ownerUserId !== null && String(actor.userId) === ownerUserId
        ? 'owner'
        : 'member',
    dangerous:
      spaceSlug !== undefined &&
      runsDangerousJobs(grantedLevel(grants, spaceSlug, String(actor.userId)))
  });

  // Cancel by call id: the starter or the owner only (the engine checks).
  socket.on('runner:job-cancel', (data, ack) => {
    void (async () => {
      try {
        for (const engine of engines.values()) {
          if (!engine.hasJobCall(data.callId)) continue;
          ack(
            await engine.jobCancel(
              { callId: data.callId },
              apiContext(data.actor)
            )
          );
          return;
        }
        ack({ error: RUNNER_NO_SUCH_JOB_CALL });
      } catch (err) {
        ack(ackError(err));
      }
    })();
  });

  socket.on('runner:job-list', (data, ack) => {
    void (async () => {
      try {
        assertRelayed('job-list', data.spaceSlug, data.actor);
        ack(await knownEngine(data.spaceSlug, data.spaceId).jobsList());
      } catch (err) {
        ack(ackError(err));
      }
    })();
  });

  socket.on('runner:job-call', (data, ack) => {
    void (async () => {
      try {
        assertRelayed('job-call', data.spaceSlug, data.actor);
        // A dangerous job from a member without the permission waits for
        // the owner: the job runner decides on the definition it runs
        // (apiContext carries the permission).
        await knownEngine(data.spaceSlug, data.spaceId).jobsCall(
          { job: data.job, params: data.params },
          apiContext(data.actor, data.spaceSlug),
          data.callId
        );
        ack({ accepted: true });
      } catch (err) {
        ack(ackError(err));
      }
    })();
  });

  socket.on('runner:job-status-request', (data, ack) => {
    for (const engine of engines.values()) {
      if (!engine.hasJobCall(data.callId)) continue;
      ack(
        engine.jobStatus({ callId: data.callId, afterSeq: data.afterSeq })
      );
      return;
    }
    ack({ error: RUNNER_NO_SUCH_JOB_CALL });
  });

  socket.on('runner:secret-submit', (data, ack) => {
    void (async () => {
      try {
        assertRelayed('secret-submit', data.spaceSlug, data.actor);
        ack(
          await knownEngine(data.spaceSlug, data.spaceId).secretsInboxSubmit({
            submitId: data.submitId,
            key: data.key,
            kind: data.kind,
            ciphertext: data.ciphertext,
            actor: apiContext(data.actor).actor
          })
        );
      } catch (err) {
        ack(ackError(err));
      }
    })();
  });

  socket.on('runner:recipient-request', (data, ack) => {
    void (async () => {
      try {
        assertRelayed('recipient-request', data.spaceSlug, relayedActor(data));
        ack({ recipient: await knownEngine(data.spaceSlug, data.spaceId).secretsRecipient() });
      } catch (err) {
        ack(ackError(err));
      }
    })();
  });

  socket.on('runner:audit-read', (data, ack) => {
    void (async () => {
      try {
        assertRelayed('audit-read', data.spaceSlug, relayedActor(data));
        ack(await knownEngine(data.spaceSlug, data.spaceId).auditRead(data.query ?? {}));
      } catch (err) {
        ack(ackError(err));
      }
    })();
  });

  // A session on another runner reads, messages or starts a session here,
  // through the server (.specs/card-sessions.md "Across runners"). The
  // server checked that the person may use both runners on those boards;
  // answerSessionOp checks this runner's own levels again, and the owner's
  // "Allow sessions to be started from other runners" for a start. An end
  // comes only from the server itself, for an outside assistant its owner
  // approved (.specs/mcp-approvals.md). The board is found the way every
  // relayed call finds it (knownEngine).
  socket.on('runner:session-op', (raw, ack) => {
    void (async () => {
      try {
        const op = sessionOpSchema.parse(raw);
        knownEngine(op.spaceSlug, op.spaceId);
        ack(await answerSessionOp(hypervisor, op));
        if (op.op === 'start' || op.op === 'end') sessionsReporter.now();
      } catch (err) {
        ack(ackError(err));
      }
    })();
  });

  // The server asks the owner's own AI for a feature it starts itself (a
  // private post's auto-tag, .specs/auto-tag.md): the same answer an app's
  // `aiPrompt` gets, as the owner's Activity job. The server sends it only to
  // the owner's runner.
  socket.on('runner:ai-prompt', (raw, ack) => {
    void trackedAiPrompt(askEngines, raw, hypervisor.owner(), activity)
      .then(ack)
      .catch((err: unknown) => ack({ error: err instanceof Error ? err.message : String(err) }));
  });

  // The server asks for a YouTube transcript for the owner (a research
  // source, .specs/scrapers.md "YouTube on the runner"): fetched with this
  // machine's yt-dlp and kept here, never sent back. Owner's runner only.
  socket.on('runner:youtube-transcript', (raw, ack) => {
    void (async () => {
      try {
        const frame = youtubeTranscriptFrameSchema.parse(raw);
        const owner = hypervisor.owner();
        if (owner.userId && String(frame.userId) !== owner.userId) {
          throw new Error('A transcript is kept only on its owner’s runner.');
        }
        ack(await saveYoutubeTranscript(frame.videoId));
      } catch (err) {
        ack(ackError(err));
      }
    })();
  });

  // The owner's connected AI app (ChatGPT, Claude...) lists this machine's
  // own skills or reads one (.specs/skills.md "Any AI app"). The server sends
  // it only to the owner's runners; a frame for anyone else is refused here.
  socket.on('runner:skills', (raw, ack) => {
    void (async () => {
      try {
        const frame = runnerSkillsFrameSchema.parse(raw);
        const owner = hypervisor.owner();
        if (owner.userId && String(frame.userId) !== owner.userId) {
          throw new Error('Only this runner’s owner reads its skills.');
        }
        ack(
          frame.op === 'list'
            ? { skills: await listMachineSkills() }
            : { content: await readMachineSkill(frame.name) }
        );
      } catch (err) {
        ack(ackError(err));
      }
    })();
  });

  // A Routine is due (.specs/routines.md): open a Chat session on its board
  // with the prompt, acting for the owner, the way start_session does
  // (session-hypervisor.ts). The server sends it only to the routine owner's
  // own runner; a frame for anyone else is refused here too. The session
  // counts toward the board's agent-started cap (MCP_SESSION_CAP).
  /** The routine sessions whose run is still waited on here. */
  const watchedRoutineSessions = new Set<string>();
  socket.on('runner:routine-due', (raw, ack) => {
    void (async () => {
      try {
        const data = routineDueFrameSchema.parse(raw);
        const owner = hypervisor.owner();
        if (owner.userId && String(data.userId) !== owner.userId) {
          throw new Error('A routine runs only on its owner’s runner.');
        }
        const board = knownEngine(data.spaceSlug).hypervisorBoard();
        // The sessions its failed runs left open end now, or they would fill
        // the cap and refuse this run and every agent's start_session.
        for (const id of reportedRoutineSessions(
          board.sessions(),
          data.routineId,
          watchedRoutineSessions
        )) {
          await board.end(id, { deleteBranch: false });
        }
        const started = board.sessions().filter((s) => s.startedVia).length;
        if (started >= MCP_SESSION_CAP) {
          throw new Error(
            `${data.spaceSlug} already has ${started} sessions started by agents or routines (the limit is ${MCP_SESSION_CAP}).`
          );
        }
        const sessionId = await board.start({
          title: data.title,
          code: false,
          baseBranch: '',
          cardId: null,
          message: data.prompt,
          startedBy: owner,
          startedVia: `routine:${data.routineId}`
        });
        await board.audit({
          actor: owner,
          action: 'session-start',
          detail: `Chat session ${sessionId} "${data.title}" for routine ${data.routineId} (run ${data.runId})`
        });
        ack({ ok: true, sessionId });
        watchedRoutineSessions.add(sessionId);
        // The run stays RUNNING on the server until the session finishes;
        // then its answer goes back as the run's output. A runner that
        // restarts mid-session never reports it, and the server's sweep
        // fails the run instead.
        void watchRoutineSession({
          state: () => board.sessions().find((s) => s.id === sessionId)?.state ?? null,
          transcript: () => board.transcript(sessionId),
          sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
          now: () => Date.now()
        })
          .then(async (result) => {
            socket.emit('runner:routine-result', { runId: data.runId, sessionId, ...result });
            // Its answer is the run's output now, so a finished run's session
            // closes instead of piling up on the board, one per day. A failed
            // one stays open for the owner to look into, until the routine's
            // next run.
            if (result.status === 'DONE') await board.end(sessionId, { deleteBranch: false });
          })
          .catch((err: unknown) => {
            console.error(
              `Routine ${data.routineId} (run ${data.runId}): could not report its session: ${err instanceof Error ? err.message : String(err)}`
            );
          })
          .finally(() => watchedRoutineSessions.delete(sessionId));
      } catch (err) {
        ack({ ok: false, error: err instanceof Error ? err.message : String(err) });
      }
    })();
  });

  // Disk and memory, for the owner's low-space banner and push
  // (healthWatch.ts). A change while offline is said on the next connect.
  // A new level also goes to status.factiii.com at once (statusPage.ts),
  // not at its next 2 minute beat; set once the beat starts, below.
  let statusBeatNow = (): void => {};
  let beatLevel: RunnerHealthAlert['level'] | null = null;
  const healthWatch = watchMachineHealth((alert) => {
    if (socket.connected) socket.emit('runner:health', alert);
    if (alert.level !== beatLevel) {
      beatLevel = alert.level;
      statusBeatNow();
    }
  });

  socket.on('connect', () => {
    console.log(`Connected. Runner "${config.runnerName}" is online.`);
    // Factiii Desktop's "Runner online" reads this, never the log above.
    writeRunnerOnline(CONFIG_DIR, { pid: process.pid, online: true, runnerName: config.runnerName });
    console.log('Waiting for connections from UI clients...\n');
    reportConnections();
    // The server keeps the last report per connection, so every (re)connect
    // says it again; until it does, the server treats every member as None.
    socket.emit('runner:access-state', accessReport());
    // The server keeps the last reading per connection, as with the grants.
    const health = healthWatch.current();
    if (health) socket.emit('runner:health', health);
    sendHeartbeat();
    // Connected: an update that brought this version stays (updateSafety.ts).
    if (markUpdateHealthy(CONFIG_DIR, currentVersion())) {
      console.log(`[update] ${currentVersion()} is up; the update stays.`);
    }
    // The session directory (sessionRelay.ts), kept per connection too: said
    // once the server answered the hello, so it is sent only to a server
    // that keeps it. Its held messages come to this runner with it.
    void serverPeer.greet().then(() => sessionsReporter.now());
    void refreshToken(false);
    void askBoardNames();
    // A first session the Desktop asked for while this runner was offline.
    void startOnboarding();
  });

  // A space's name, and so its slug, changed on the server.
  socket.on('runner:space-renamed', ({ spaceId, slug, name }) => {
    seeBoard(spaceId, slug, name);
  });

  // The server says a user is no longer a member of a board: their level
  // there ends, as if the owner had set None. The server only takes away:
  // the user and the board are all that is read, and a user with no level
  // on that board changes nothing.
  socket.on('runner:member-removed', (data: unknown) => {
    const { userId, board } = (data ?? {}) as { userId?: unknown; board?: unknown };
    if (!ownerUserId || typeof userId !== 'string' || typeof board !== 'string') return;
    applyLevel(
      ownerUserId,
      board,
      userId,
      'none',
      { actor: { userId: '', name: 'Factiii' }, via: 'api' },
      ' (board membership ended)'
    );
    // What they read in Runner as a member of that board ends too, on the
    // links they hold now; one with nothing else left is closed.
    const boardId = boardOf(board)?.id;
    for (const [scope, close] of [...linkClosers]) {
      if (scope.role !== 'member' || scope.userId !== userId) continue;
      scope.boardIds = (scope.boardIds ?? []).filter((id) => id !== boardId);
      if (!mayConnect(scope)) close();
    }
  });

  // The owner's share list as Factiii keeps it, sent on every connect and
  // when a share or a shared board goes: a share the owner removed while
  // their app was away from this runner ends here now, not at the app's next
  // connection. It only takes away (vault/service.ts `setFactiiiShares`
  // with `prune`): the list is checked there, and nothing in it is added.
  socket.on('runner:factiii-shares', (data: unknown) => {
    const { shares, boardGone } = (data ?? {}) as { shares?: unknown; boardGone?: unknown };
    if (!ownerUserId) return;
    void vault
      .handle('vaultFactiiiShares', { shares, prune: true }, { ...ownerActor, role: 'owner' })
      .catch((err: unknown) => {
        console.error(`[vault] shares not updated from Factiii: ${err instanceof Error ? err.message : String(err)}`);
      });
    // A deleted board's members read nothing here as its members, on the
    // links they hold now; one with nothing else left is closed.
    if (typeof boardGone !== 'number') return;
    for (const [scope, close] of [...linkClosers]) {
      if (scope.role !== 'member' || !scope.boardIds?.includes(boardGone)) continue;
      scope.boardIds = scope.boardIds.filter((id) => id !== boardGone);
      if (!mayConnect(scope)) close();
    }
  });

  socket.on('disconnect', (reason: string) => {
    console.log(`Disconnected: ${reason}. Reconnecting...`);
    serverPeer.reset();
    // The next connection has no directory report yet.
    sessionsReporter.reset();
    writeRunnerOnline(CONFIG_DIR, { pid: process.pid, online: false, runnerName: config.runnerName });
    // The server drops every relayed link with the socket, and a client dials
    // a fresh one once it sees this runner come back.
    for (const link of socketLinks.values()) link.close();
  });

  socket.on('connect_error', (err: Error) => {
    console.error(`Connection error: ${err.message}`);
    // What the server says to an access token it cannot accept or refresh: a
    // bad signature, a refresh token left unused past its idle limit, a
    // legacy token (no `exp`, refused on every runner), or a token chain the
    // server ended because a replaced refresh token was used.
    if (err.message === 'invalid runner token') {
      console.error(
        'The server no longer accepts this runner\'s token. Pair it again with "factiii-runner connect".'
      );
    }
  });

  // ── Heartbeat and token refresh (.specs/runner-token.md, "Runner token") ──
  // The heartbeat tells the server this runner's version and that it is here;
  // the server stores both on the runner's row. A server from before the event
  // ignores it. It carries the handshake's features too (runnerHello), so a
  // server that missed the hello still knows them.
  const sendHeartbeat = (): void => {
    if (socket.connected) {
      socket.emit('runner:heartbeat', runnerHello(currentVersion()));
    }
  };

  /** Trade the refresh token for a new access token and a new refresh token
   *  when the access token is due. `force` is the server saying the access
   *  token already expired, whatever this clock thinks. The new pair is saved
   *  the way the pairing saved the first one (writeRunnerConfig: the
   *  keychain-sealed config.json, on every platform), read back, confirmed to
   *  the server (`runner:token-saved`) and used for the next handshake. A
   *  failure changes nothing: the current token stays, and the next try is an
   *  hour away (RUNNER_TOKEN_REFRESH_RETRY_MS), or at once if the server says
   *  the token expired. The rules are in createTokenKeeper (runnerToken.ts). */
  const tokenKeeper = createTokenKeeper({
    config,
    refreshToken: refreshTokenAtStart,
    requestRefresh: (data) =>
      socket
        .timeout(RUNNER_TOKEN_REFRESH_ACK_TIMEOUT_MS)
        .emitWithAck('runner:token-refresh', data),
    requestSaved: (data) =>
      socket
        .timeout(RUNNER_TOKEN_REFRESH_ACK_TIMEOUT_MS)
        .emitWithAck('runner:token-saved', data),
    write: writeRunnerConfig,
    read: readRunnerConfig,
    onRefreshed: (reconnect) => {
      socket.auth = { runnerToken: config.authToken };
      // The connection was refresh-only. Come back with the new token.
      if (reconnect) socket.disconnect().connect();
    },
    log: (line) => console.log(line)
  });
  const refreshToken = async (force: boolean): Promise<void> => {
    if (!socket.connected) return;
    await tokenKeeper.run(force);
  };

  socket.on('runner:token-expired', () => {
    console.log('[token] The token expired. Asking the server for a new one...');
    void refreshToken(true);
  });

  const heartbeatTimer = setInterval(() => {
    sendHeartbeat();
    void refreshToken(false);
  }, heartbeatIntervalMs());
  // status.factiii.com, apart from Factiii's servers: off until the owner
  // sets it (statusPage.ts). The level is the health watch's, read every 30 s.
  const statusBeat = startStatusHeartbeat({
    runnerName: () => config.runnerName,
    version: currentVersion(),
    level: () => healthWatch.current()?.level ?? null
  });
  statusBeatNow = statusBeat.now;

  /** Serve one client link: scope it, replay state on open, and dispatch what
   *  it sends. Shared by both transports — a WebRTC data channel and a link
   *  relayed over the server socket — which differ only in how a frame moves. */
  const attachChannel = (
    dc: Wire,
    scope: ChannelScope,
    peerId: string,
    /** Which transport carries it: the relay is the server, so a password
     *  or a secret value is refused on it (relaySecretsRefusal). */
    transport: ChannelTransport,
    /** Ends the whole link (the peer connection, or the relayed link). */
    closeLink: () => void,
    onGone?: () => void
  ) => {
    channelScopes.set(dc, scope);
    const linkId = randomBytes(8).toString('hex');
    linkInfo.set(dc, { id: linkId, transport, connectedAt: Date.now() });
    linkClosers.set(scope, closeLink);

    // Per-channel reassembler — large incoming messages (e.g. ask
    // payloads with full board context) arrive split into chunks.
    const reassembler = makeChunkReassembler();

    const sendToChannel = (msg: string) => {
      for (const frame of chunkWire(msg)) {
        try {
          dc.sendMessage(frame);
        } catch {
          // peer may have disconnected
        }
      }
    };

    // terminal produces a frame per stdout chunk; the manager chunks itself.
    const sendRawToChannel = (frame: string) => {
      try {
        dc.sendMessage(frame);
      } catch {
        // peer may have disconnected
      }
    };

    terminalByChannel.set(
      dc,
      new TerminalManager(
        sendRawToChannel,
        (postId) => findCardTargetInScope(scope, postId),
        (postId) => findCardWorkdirInScope(scope, postId),
        // The board's Codex access (codex-permissions.ts), for a Codex the
        // tab launches: read at each launch, so it holds across restarts.
        (postId) => findCodexAccessInScope(scope, postId),
        (postId) => chatClaimsTabInScope(scope, postId),
        // What the board starts in a new terminal, for a session's first
        // tab opened on the Terminal.
        (postId) => findTerminalDefaultInScope(scope, postId),
        (postId) => holderRoleInScope(scope, postId)
      )
    );

    // Replay session state to whoever just connected: session-update only
    // fires on phase changes, so a mid-session refresh would see nothing.
    dc.onOpen(() => {
      // Tell the client which version this runner is on, so the board can
      // compare against npm's latest and offer an update if it's behind, and
      // what it supports (.specs/versioning.md "Protocol"), so a newer app
      // turns off what this runner lacks instead of sending it.
      sendToChannel(JSON.stringify(runnerInfoFrame(currentVersion())));
      // And, to its owner, how its connection storage is doing - the same
      // frame an unlock broadcasts. It is how the app learns, with no settings
      // panel open, that this runner is waiting for its old password.
      if (scope.role === 'owner') {
        sendToChannel(
          JSON.stringify({
            type: 'runner-secure',
            status: credentialStoreStatus()
          })
        );
      }

      // Who has the video stream, for a panel that opens later.
      if (reaches(scope, 'jobs')) {
        sendToChannel(
          JSON.stringify({
            type: 'runner-screen-holder',
            holder: screenHolderView(screenHold, scope)
          })
        );
      }

      for (const [spaceSlug, engine] of engines.entries()) {
        // Only replay boards this channel has a level on.
        if (levelOn(scope, spaceSlug) === 'none') continue;
        const sessions = engine.cardSessions();
        for (const summary of Object.values(sessions)) {
          const msg = JSON.stringify({
            type: 'event',
            spaceSlug,
            event: `board-agent:${spaceSlug}:session-update`,
            payload: withHolder(summary, engine, scope)
          });
          sendToChannel(msg);
        }
        // Events only ever pushed on change - a waiting secrets prompt
        // above all (see connectReplay).
        for (const { event, payload } of engine.connectReplay()) {
          sendToChannel(
            JSON.stringify({
              type: 'event',
              spaceSlug,
              event: `board-agent:${spaceSlug}:${event}`,
              payload
            })
          );
        }
        // Same reason, for the non-session work: a client that connects
        // mid-deploy would otherwise see nothing until the next phase.
        for (const activity of engine.activity.list()) {
          sendToChannel(
            JSON.stringify({
              type: 'event',
              spaceSlug,
              event: `board-agent:${spaceSlug}:activity-update`,
              payload: activity
            })
          );
        }
      }
    });

    dc.onMessage((raw: string | Buffer) => {
      const rawStr = typeof raw === 'string' ? raw : raw.toString('utf-8');
      const msgStr = reassembler.feed(rawStr);
      if (msgStr === null) return;

      try {
        const parsed = JSON.parse(msgStr) as {
          type?: string;
          spaceSlug?: string;
          event?: string;
          payload?: unknown;
        };
        // The app's half of the handshake: kept for this link. Nothing on the
        // runner turns on or off by it yet (CLIENT_FEATURES is empty); an app
        // that sends none is from before it.
        if (parsed.type === 'client-hello') {
          const hello = parseHello(parsed);
          if (hello) clientHellos.set(dc, hello);
          return;
        }
        if (parsed.type === 'terminal') {
          // A terminal is a shell as the runner user: owner-only unless
          // the owner gave this member the Shell level, whatever the
          // client offers to show. Which board is checked when it opens
          // (findCardTargetInScope).
          if (!reaches(scope, 'shell')) return;
          const mgr = terminalByChannel.get(dc);
          if (mgr) {
            mgr.handle(
              parsed as unknown as Parameters<TerminalManager['handle']>[0]
            );
          }
          return;
        }
        if (
          parsed.type === 'runner-control' &&
          (parsed as { action?: string }).action === 'update'
        ) {
          // No board: the self-update is the owner's on all of them.
          const anyBoard = scope.role === 'owner' ? 'owner' : 'none';
          if (!rawUseAllowed(anyBoard, 'runner-control')) return;
          void applyUpdateAndRestart();
          return;
        }
        if (
          parsed.type === 'broadcast' &&
          parsed.spaceSlug &&
          parsed.event
        ) {
          // Sender must have a level on this board, and the relay only
          // reaches other channels that have one.
          if (levelOn(scope, parsed.spaceSlug) === 'none') return;
          const eventMsg = JSON.stringify({
            type: 'event',
            event: `board-agent:${parsed.spaceSlug}:${parsed.event}`,
            payload: parsed.payload
          });
          const frames = chunkWire(eventMsg);
          for (const [other, otherScope] of channelScopes) {
            if (other === dc) continue;
            if (levelOn(otherScope, parsed.spaceSlug) === 'none') continue;
            for (const frame of frames) {
              try {
                other.sendMessage(frame);
              } catch {
                break;
              }
            }
          }
          return;
        }
      } catch {
        // fall through to dispatch handling
      }

      handleDataChannelMessage(
        msgStr,
        scope,
        transport,
        sendToChannel,
        broadcastToBoard,
        getEngine,
        broadcastSecure,
        channelAccess,
        vault,
        localAiTags,
        askEngines,
        runnerParts,
        cliSignins,
        keepAwake,
        nuke,
        gitConnections,
        {
          connections: () => runnerConnections.connections(linkId),
          logs: (payload) => runnerConnections.logs(payload)
        },
        activity,
        mail
      );
    });

    dc.onClosed(() => {
      console.log(`Link closed with ${peerId}`);
      channelScopes.delete(dc);
      linkInfo.delete(dc);
      const mgr = terminalByChannel.get(dc);
      if (mgr) {
        mgr.destroyAll();
        terminalByChannel.delete(dc);
      }
      // A dropped link must not keep the screen: free it for the next person.
      // A peer's link is gone once its last channel is.
      if (![...channelScopes.values()].includes(scope)) {
        linkClosers.delete(scope);
        releaseScreenIfGone(scope);
      }
      onGone?.();
    });
  };

  // Socket-relay links, keyed `${fromSocketId}:${linkId}`: the transport for a
  // client on a network that blocks WebRTC. Every frame rides the server
  // socket; past that, a link is served exactly like a data channel. No
  // simulator video here — that needs a media track.
  const socketLinks = new Map<
    string,
    { feed: (frame: string) => void; close: () => void }
  >();

  socket.on('runnerSocketOpen', ({ fromSocketId, linkId, scope }) => {
    const key = `${fromSocketId}:${linkId}`;
    socketLinks.get(key)?.close();
    const channelScope = toChannelScope(scope);
    if (!channelScope) {
      console.error(
        `Refused socket link from ${fromSocketId}: the server sent no scope`
      );
      socket.emit('runnerSocketClose', { targetSocketId: fromSocketId, linkId });
      return;
    }
    // Mail never rides the relay (MAIL_ACTIONS), so a link that could only
    // carry mail is not opened on it.
    if (!mayConnect(channelScope) || mailOnly(channelScope)) {
      console.error(
        `Refused socket link from ${fromSocketId}: no level on any board`
      );
      socket.emit('runnerSocketClose', { targetSocketId: fromSocketId, linkId });
      return;
    }
    console.log(`Socket link opened with ${fromSocketId}`);

    let open = true;
    let handleOpen = () => {};
    let handleMessage: (msg: string | Buffer) => void = () => {};
    let handleClosed = () => {};
    const wire: Wire = {
      sendMessage: (frame) => {
        if (!open) return false;
        socket.emit('runnerSocketData', {
          targetSocketId: fromSocketId,
          linkId,
          data: frame
        });
        return true;
      },
      onOpen: (cb) => {
        handleOpen = cb;
      },
      onMessage: (cb) => {
        handleMessage = cb;
      },
      onClosed: (cb) => {
        handleClosed = cb;
      }
    };
    const close = () => {
      if (!open) return;
      open = false;
      socketLinks.delete(key);
      handleClosed();
    };
    socketLinks.set(key, { feed: (frame) => handleMessage(frame), close });

    attachChannel(wire, channelScope, fromSocketId, 'socket', () => {
      socket.emit('runnerSocketClose', { targetSocketId: fromSocketId, linkId });
      close();
    });
    // Opened goes out first so the client has a channel before the replay
    // that handleOpen sends; the server relays both in order.
    socket.emit('runnerSocketOpened', { targetSocketId: fromSocketId, linkId });
    handleOpen();
  });

  socket.on('runnerSocketData', ({ fromSocketId, linkId, data }) => {
    socketLinks.get(`${fromSocketId}:${linkId}`)?.feed(data);
  });

  socket.on('runnerSocketClose', ({ fromSocketId, linkId }) => {
    socketLinks.get(`${fromSocketId}:${linkId}`)?.close();
  });

  socket.on('runnerOffer', (data: RunnerOfferData) => {
    console.log(`Received WebRTC offer from ${data.fromSocketId}`);
    // Step timings for this link, from the offer's arrival: answer sent, ICE
    // connected, channel open. Logged on one line once the channel opens
    // (.specs/runner-link.md "Step timings"); the client logs its own half
    // under the same link id.
    const offerAt = Date.now();
    const steps: string[] = [];
    const step = (name: string) => steps.push(`${name}=${Date.now() - offerAt}ms`);
    const linkTag = data.linkId ? ` link=${data.linkId}` : '';

    // Access this connection gets, vouched by the server. Owner = all boards;
    // a shared member = only the boards on the offer's scope.
    const scope = toChannelScope(data.scope);
    if (!scope) {
      // Unanswered on purpose: the caller's own timeout ends it, the same as
      // an offer the server declined to relay.
      console.error(
        `Refused WebRTC offer from ${data.fromSocketId}: the server sent no scope`
      );
      return;
    }
    if (!mayConnect(scope)) {
      // Unanswered, as above.
      console.error(
        `Refused WebRTC offer from ${data.fromSocketId}: no level on any board`
      );
      return;
    }
    if (!mailLinkOk(scope)) {
      // Unanswered too: too many people delivering mail at once.
      console.error(
        `Refused WebRTC offer from ${data.fromSocketId}: too many mail links`
      );
      return;
    }

    try {
      // Never let building this list cost the answer. A throw here used to
      // escape before the offer was answered, so the client waited out its
      // fifteen seconds — including clients on the same network that needed no
      // relay at all. Falling back to STUN loses relayed connections; throwing
      // lost every connection.
      let iceServers: (string | IceServer)[];
      try {
        iceServers = toRtcIceServers(data.iceServers);
      } catch (error) {
        console.error('[webrtc] ICE server list unusable, using STUN:', error);
        iceServers = ['stun:stun.l.google.com:19302'];
      }
      console.log(
        `[webrtc] ICE servers: ${iceServers
          // Never log the password — this line is what showed the credentials
          // were arriving, so it has to stay readable and safe.
          .map((u) =>
            typeof u === 'string'
              ? u
              : `${u.relayType}:${u.hostname}:${u.port} user=${u.username?.slice(0, 8)}…`
          )
          .join(', ')}`
      );
      const peer = new PeerConnection('runner', { iceServers });
      // The Vault mailbox's hello signs this link's two DTLS certificates
      // (mail/daemonMail.ts): the answer made here, the offer taken.
      mail.bindLink(scope, () => ({
        local: peer.localDescription()?.sdp,
        remote: data.offer.sdp
      }));

      // What this side of the handshake managed, reported once it settles. The
      // runner used to be the only party that knew whether it had allocated a
      // relay, and it only said so on its own console — which nobody reads
      // until a link has already failed.
      const view = {
        local: new Set<string>(),
        remote: new Set<string>(),
        relays: 0,
        gathering: 'new',
        ice: 'new'
      };
      const candidateType = (candidate: string): string =>
        /\btyp (\w+)/.exec(candidate)?.[1] ?? 'unknown';
      let reported = false;
      const report = (outcome: 'connected' | 'failed') => {
        if (reported || !data.linkId) return;
        reported = true;
        // Which pair won, so the server can count how often a link lands on a
        // TURN relay. The runner is one end of every link, which makes this
        // the only reading for a phone — react-native-webrtc reports no pairs.
        // Candidate types and transport only: no address leaves the runner.
        let pair: { local: string; remote: string; protocol: string } | null =
          null;
        if (outcome === 'connected') {
          try {
            const selected = peer.getSelectedCandidatePair();
            if (selected) {
              pair = {
                local: selected.local.type,
                remote: selected.remote.type,
                protocol: selected.local.transportType
              };
            }
          } catch {
            // No nominated pair to read; the link is counted as unknown.
          }
        }
        socket.emit('runnerLinkReport', {
          linkId: data.linkId,
          peerSocketId: data.fromSocketId,
          outcome,
          pair,
          detail: [
            `ice=${view.ice} gathering=${view.gathering} relays=${view.relays}`,
            `local=${[...view.local].join(',') || 'none'}`,
            `remote=${[...view.remote].join(',') || 'none'}`,
            // Hostname and port only — the credential never leaves the runner.
            `turn=${iceServers
              .map((u) =>
                typeof u === 'string' ? u : `${u.relayType}:${u.hostname}:${u.port}`
              )
              .join(' ')}`
          ].join('\n')
        });
      };

      const iceCandidateHandler = (msg: RunnerIceCandidateData) => {
        // Two dials from one client can be in flight at once (a link and its
        // upgrade try): a candidate tagged for another link is not this one's.
        if (msg.linkId && data.linkId && msg.linkId !== data.linkId) return;
        if (msg.fromSocketId === data.fromSocketId) {
          console.log(`[webrtc] remote ICE candidate: ${msg.candidate.candidate.slice(0, 60)}...`);
          view.remote.add(candidateType(msg.candidate.candidate));
          peer.addRemoteCandidate(
            msg.candidate.candidate,
            msg.candidate.sdpMid || ''
          );
        }
      };
      socket.on('runnerIceCandidate', iceCandidateHandler);

      let iceHandlerActive = true;
      const detachIceHandler = () => {
        if (!iceHandlerActive) return;
        iceHandlerActive = false;
        socket.off('runnerIceCandidate', iceCandidateHandler);
      };

      peer.onStateChange((state: string) => {
        console.log(`[webrtc] peer state: ${state}`);
        view.ice = state;
        if (state === 'connected') {
          step('connected');
          report('connected');
        }
        if (
          state === 'failed' ||
          state === 'closed' ||
          state === 'disconnected'
        ) {
          // Only a real failure is worth a report; a closed or disconnected
          // peer that already connected has nothing new to say.
          if (state === 'failed') report('failed');
          detachIceHandler();
        }
      });

      peer.onGatheringStateChange((state: string) => {
        console.log(`[webrtc] gathering state: ${state}`);
        view.gathering = state;
      });

      peer.onLocalCandidate((candidate: string, mid: string) => {
        console.log(`[webrtc] local ICE candidate: ${candidate.slice(0, 60)}...`);
        const type = candidateType(candidate);
        view.local.add(type);
        if (type === 'relay') view.relays += 1;
        socket.emit('runnerIceCandidate', {
          targetSocketId: data.fromSocketId,
          // 0 rather than null. A browser accepts a null index, but a mobile
          // client on the New Architecture passes this straight into codegen'd
          // JSI bindings that type-check it as a number, and null throws there —
          // rejecting every candidate we send and stranding the link at
          // checking. sdpMid identifies the m-line on its own, so the index is
          // redundant here anyway.
          candidate: { candidate, sdpMid: mid, sdpMLineIndex: 0 },
          ...(data.linkId ? { linkId: data.linkId } : {})
        });
      });

      // Must register callbacks BEFORE setRemoteDescription —
      // setting remote desc triggers answer generation immediately
      peer.onLocalDescription((sdp: string, _type: DescriptionType) => {
        // Only now is the payload type known. A packet stamped with one the far
        // end never mapped is dropped silently: a connected peer, a live track,
        // and no picture.
        const payloadType = negotiatedH264PayloadType(sdp, SIMULATOR_PROFILE);
        if (payloadType !== null) {
          simulatorSink?.packetizer.setPayloadType(payloadType);
        }
        // libdatachannel's answer carries no `a=ssrc:`, so the media id is the
        // only thing the receiver can demux on. Without it the packets arrive
        // and are discarded unattributed — verified against Chrome.
        const mid = negotiatedMid(sdp);
        if (mid) simulatorSink?.packetizer.setMidExtension(mid.id, mid.mid);
        console.log(`Sending answer to ${data.fromSocketId}`);
        step('answer');
        socket.emit('runnerAnswer', {
          targetSocketId: data.fromSocketId,
          answer: { sdp, type: 'answer' as const },
          ...(data.linkId ? { linkId: data.linkId } : {})
        });
      });

      peer.onDataChannel((dc: NDCDataChannel) => {
        console.log(
          `Data channel "${dc.getLabel()}" opened with ${data.fromSocketId}`
        );
        step('channel');
        console.log(`[webrtc] timings${linkTag}: ${steps.join(' ')}`);
        attachChannel(
          dc,
          scope,
          data.fromSocketId,
          'webrtc',
          () => peer.close(),
          detachIceHandler
        );
      });

      // Before setRemoteDescription so the answer carries the video m-line. The
      // browser offers a recvonly transceiver at connect for exactly this, so
      // nothing ever renegotiates.
      let simulatorSink: SimulatorSink | null = null;
      if (!data.offer.sdp.includes('m=video')) {
        console.log('[simulator] offer has no video m-line; no track for this peer');
      }
      if (data.offer.sdp.includes('m=video')) {
        try {
          // The string, not `Direction.SendOnly`: that is a `const enum` in the
          // .d.ts, so it type-checks and is `undefined` at run time — esbuild
          // cannot inline a const enum imported from a declaration file. This is
          // the enum's own value, and getting it wrong fails silently: the
          // constructor throws, the catch below logs, and the panel just never
          // receives video.
          const media = new Video('sim', 'SendOnly' as Direction);
          media.addH264Codec(SIMULATOR_PAYLOAD_TYPE);
          media.addSSRC(SIMULATOR_SSRC, 'sim');
          const track = peer.addTrack(media);
          simulatorSink = {
            track,
            packetizer: new H264Packetizer({
              payloadType: SIMULATOR_PAYLOAD_TYPE,
              ssrc: SIMULATOR_SSRC
            }),
            link: scope
          };
          const sink = simulatorSink;
          simulatorSinks.add(sink);
          track.onClosed(() => {
            simulatorSinks.delete(sink);
            releaseScreenIfGone(scope);
          });
        } catch (err) {
          console.error('Could not add the simulator video track:', err);
        }
      }

      try {
        peer.setRemoteDescription(data.offer.sdp, DescriptionType.Offer);
      } catch (err) {
        detachIceHandler();
        console.error('Failed to set remote description:', err);
        // An offer it could not take never connects: let the peer and its
        // video track go now rather than leave them open.
        try {
          peer.close();
        } catch {
          // already closed
        }
      }
    } catch (err) {
      console.error('Failed to handle WebRTC offer:', err);
    }
  });

  socket.connect();

  // Keep process alive and clean up on exit
  const cleanup = () => {
    for (const engine of engines.values()) {
      engine.destroy();
    }
    embedder.stop();
    // Closes the narrow path; the Codex copy-back it starts is best effort
    // here, since the process exits next (the 5-minute sync is the real one).
    void devVm?.stop();
    // Lid closed off before exiting: the setting outlives the process.
    keepAwake.shutdown();
    clearInterval(heartbeatTimer);
    autoUpdate.stop();
    statusBeat.stop();
    socket.disconnect();
  };

  // Nuke this runner, from Runner Settings > Danger zone (daemonNuke.ts,
  // nuke.ts). Unpair on this live socket first, then the service, every
  // session, the keychain entry, the secrets and the folder; then exit, and
  // stay down. Frames go to the owner's links only.
  const nukeExec = (bin: string, args: string[]) => run(bin, args, { timeoutMs: 60_000 });
  const nuke = createDaemonNuke({
    dir: CONFIG_DIR,
    expectedDir: runnerDir(),
    ownerUserId,
    host: machineNukeHost({
      dir: CONFIG_DIR,
      exec: nukeExec,
      unpair: async () => {
        if (!socket.connected) {
          socket.disconnect();
          return unpairOverSocket(config.serverUrl, config.authToken);
        }
        const res = await socket
          .timeout(15_000)
          .emitWithAck('runner:unpair', {})
          .catch(() => {
            throw new Error(
              'The server did not answer the unpair. Nothing was erased. Remove this runner in Runner Settings on another device, then nuke again.'
            );
          });
        socket.disconnect();
        if ('error' in res) throw new Error(`The server refused the unpair: ${res.error}`);
        return [res.removed ? 'Unpaired and removed from Factiii.' : 'Already unpaired.'];
      },
      stopWork: async () => {
        // Engines first: their terminals, card sessions, simulator and screen
        // streams. Then keep-awake, then what is left on the tmux server.
        cleanup();
        keepAwake.set({ on: false, until: null });
        return [
          'Stopped every board’s sessions and the simulator stream.',
          'Keep-awake is off.',
          ...(await stopTmuxSessionsIn(CONFIG_DIR, nukeExec))
        ];
      },
      keepServiceRunning: async () =>
        runnerService ? (await runnerService.status()).thisRunner : false
    }),
    broadcast: (progress) => {
      const frames = chunkWire(JSON.stringify({ type: 'runner-nuke', progress }));
      for (const [dc, scope] of channelScopes) {
        if (scope.role !== 'owner') continue;
        for (const frame of frames) {
          try {
            dc.sendMessage(frame);
          } catch {
            // peer may have disconnected
          }
        }
      }
    },
    // A moment for the last frame to leave. Exit 0: the supervisor (and a
    // service, whose file is gone) does not relaunch it.
    exit: () => setTimeout(() => process.exit(0), 1500)
  });

  // Update approved (or automatic, autoUpdate.ts): install, tell clients,
  // then exit RESTART_FOR_UPDATE so the supervisor relaunches on the new
  // code. A failed install stays up. The automatic one goes ahead only with a
  // copy of this version to roll back to (installLatest requireRollback).
  const applyUpdateAndRestart = async (auto = false) => {
    console.log(
      auto
        ? '[update] installing the new release automatically...'
        : '[update] update approved by a client — installing latest...'
    );
    const status = (state: 'installing' | 'restarting' | 'failed') =>
      broadcastToAll(JSON.stringify({ type: 'runner-update', state }));

    // A nuke is erasing this runner: a relaunch now would come back up in a
    // half-erased folder. The nuke ends with an exit of its own.
    if (nuke.running()) {
      console.log('[update] not installing: this runner is being nuked.');
      status('failed');
      return;
    }
    status('installing');
    if (!(await installLatest({ runnerDir: CONFIG_DIR, requireRollback: auto }))) {
      status('failed');
      return;
    }
    status('restarting');
    cleanup();
    await closeVault();
    process.exit(RESTART_FOR_UPDATE);
  };

  // Up for a while without crashing: an update that brought this version
  // stays, even with the server unreachable (updateSafety.ts).
  setTimeout(() => markUpdateHealthy(CONFIG_DIR, currentVersion()), HEALTHY_AFTER_MS).unref();
  // The automatic update: on unless the owner turned it off (`factiii-runner
  // update auto off`), never while work an update would cut is running, and
  // never in the runner Factiii Desktop carries (it updates with the app).
  const autoUpdate = startAutoUpdate({
    enabled: () =>
      process.env.FACTIII_BUNDLED_RUNNER !== '1' && readUpdateSettings(CONFIG_DIR).auto,
    busy: () => {
      const work = runnerWork();
      return nuke.running() || work.sessions > 0 || work.jobs > 0;
    },
    latest: latestAvailable,
    failed: (version) => hasFailed(CONFIG_DIR, version),
    // A successful install exits for the relaunch, so coming back here
    // means it did not go through.
    apply: async (version) => {
      await applyUpdateAndRestart(true);
      recordLastUpdate(CONFIG_DIR, {
        kind: 'skipped',
        version,
        reason: 'install-failed',
        at: Date.now()
      });
    },
    log: (line) => console.log(line),
    // The Software tab's last-outcome line (updateSafety.ts).
    record: (result) => recordLastUpdate(CONFIG_DIR, result)
  });
  // A release went out (the server heard it from the release workflow): look
  // within the minute rather than at the daily check. The look reads npm and
  // GitHub itself; the event's version is not trusted for anything.
  socket.on('runner:release', () => autoUpdate.soon());

  /** An unlocked Vault's last encrypted dump before the process goes
   *  (shared/vault-core/sealedDb.ts): its writes since the last flush. Bounded, so a
   *  stuck database cannot hold the exit. */
  async function closeVault(): Promise<void> {
    findingsJob.stop();
    mail.close();
    stopActivityPurge();
    sessionsReporter.stop();
    await Promise.race([
      vault.close().catch(() => undefined),
      new Promise((resolve) => setTimeout(resolve, 15_000).unref())
    ]);
  }

  // Disconnected from Settings. Stop every job and exit; the supervisor only
  // relaunches on RESTART_FOR_UPDATE, so this stays down.
  socket.on('runnerRevoked', () => {
    // A nuke unpairs first and exits when its erase is done.
    if (nuke.running()) return;
    console.log(
      '\nThis runner was disconnected from your Factiii account. Stopping all jobs...'
    );
    cleanup();
    void closeVault().finally(() => process.exit(0));
  });

  process.on('SIGINT', () => {
    console.log('\nShutting down...');
    cleanup();
    void closeVault().finally(() => process.exit(0));
  });

  process.on('SIGTERM', () => {
    cleanup();
    void closeVault().finally(() => process.exit(0));
  });

  // Block forever: the supervisor exits when this resolves. Real exits go
  // through the handlers above.
  await new Promise<never>(() => {});
}

/** A session summary as one link sees it: with who holds it
 *  (CardAISessionSummary.startedBy), and, for that person only, the messages
 *  waiting for their approval. A session with no starter recorded counts as
 *  the owner's (session.ts startedBy). */
function withHolder(
  payload: unknown,
  engine: BoardAgentEngine | undefined,
  scope: ChannelScope
): unknown {
  if (!engine || !payload || typeof payload !== 'object') return payload;
  const summary = payload as Partial<CardAISessionSummary>;
  if (typeof summary.postId !== 'string') return payload;
  const starter = engine.sessionStarter(summary.postId) ?? {
    ...ownerActor,
    role: 'owner' as const
  };
  const held = sameHolder(scope, starter) ? engine.heldMessages(summary.postId) : [];
  return {
    ...summary,
    startedBy: personOf(starter),
    ...(held.length > 0 ? { heldMessages: held } : {})
  };
}

/** cardSessions and cardSession, as this link gets them: each summary with
 *  who holds it. Anything else as it is. */
function holderSessionView(
  action: string,
  result: unknown,
  engine: BoardAgentEngine,
  scope: ChannelScope
): unknown {
  if (action === 'cardSession') return withHolder(result, engine, scope);
  if (action !== 'cardSessions' || !result || typeof result !== 'object') return result;
  return Object.fromEntries(
    Object.entries(result).map(([postId, summary]) => [
      postId,
      withHolder(summary, engine, scope)
    ])
  );
}

const JOB_ENGINES = new Set<unknown>(RUNNER_JOB_ENGINES);
const asJobEngine = (raw: unknown) => (JOB_ENGINES.has(raw) ? (raw as RunnerJobEngine) : null);

/** The `cli` of a runner-wide sign-in action (deviceLoginStart, …). */
function signinCli(payload: unknown): DeviceLoginCli {
  const cli = (payload as { cli?: unknown } | null)?.cli;
  if (cli !== 'codex' && cli !== 'grok') throw new Error('Unknown CLI.');
  return cli;
}

/** One `aiPrompt`, as an `ai-request` job in the runner's Activity: the
 *  prompt and the answer are its log, and Stop aborts it. */
async function trackedAiPrompt(
  engines: AiPromptEngines,
  payload: unknown,
  scope: Parameters<typeof personOf>[0],
  activity: ActivityHost
): Promise<Awaited<ReturnType<typeof answerAiPrompt>>> {
  const asked = (payload ?? {}) as { prompt?: unknown; engine?: unknown };
  const controller = new AbortController();
  const job = activity.start({
    type: 'ai-request',
    engine: asJobEngine(asked.engine),
    startedBy: personOf(scope),
    log: true,
    stop: () => controller.abort()
  });
  if (typeof asked.prompt === 'string') job.log(`Prompt:\n${asked.prompt}\n\n`);
  try {
    const answer = await answerAiPrompt(engines, payload, controller.signal);
    job.setEngine(answer.engine);
    job.log(`Answer (${answer.engine}):\n${answer.text}\n`);
    job.end('done');
    return answer;
  } catch (err) {
    job.end('failed', err instanceof Error ? err.message : String(err));
    throw err;
  }
}

/** What an Ask log entry adds to its job's log: the answer as it streams
 *  (Claude's `text-append` pieces; a whole `text` only from an engine that
 *  streams none, as Codex), and tools and errors on their own lines.
 *  Thinking and system lines are left out. */
function askLogLine(): (entry: { type: string; content: string }) => string {
  let streamed = false;
  return ({ type, content }) => {
    if (type === 'text-append') {
      streamed = true;
      return content;
    }
    if (type === 'text') return streamed ? '' : `${content}\n`;
    if (type === 'tool' || type === 'error') return `\n[${type}] ${content}\n`;
    return '';
  };
}

/** Ask Board's turn, as an `ask` job ("Ask AI · <board>"). */
function startAskJob(
  activity: ActivityHost,
  engine: BoardAgentEngine,
  spaceSlug: string,
  payload: unknown,
  scope: ChannelScope
) {
  const asked = (payload ?? {}) as { question?: unknown; provider?: unknown; conversationId?: unknown };
  const conversationId = typeof asked.conversationId === 'string' ? asked.conversationId : undefined;
  const boardName = boardLabel(knownBoards(CONFIG_DIR).find((b) => b.slug === spaceSlug), spaceSlug);
  const job = activity.start({
    type: 'ask',
    engine: asJobEngine(asked.provider),
    title: `Ask AI · ${boardName}`,
    board: spaceSlug,
    boardName,
    startedBy: personOf(scope),
    log: true,
    // An older client names no conversation, and its turn cannot be told
    // from the board's other Asks (the engine takes the current one when it
    // starts): stopping them all would end other people's, so it has no Stop.
    stop: conversationId === undefined ? undefined : () => engine.askStop(conversationId)
  });
  // No provider asked for: the row shows the board's.
  if (!asJobEngine(asked.provider)) {
    void engine
      .getConfig()
      .then((config) => job.setEngine(asJobEngine(config.provider)))
      .catch(() => undefined);
  }
  if (typeof asked.question === 'string') job.log(`Question:\n${asked.question}\n\nAnswer:\n`);
  return job;
}

async function handleDataChannelMessage(
  raw: string,
  scope: ChannelScope,
  transport: ChannelTransport,
  sendToChannel: (msg: string) => void,
  broadcastToBoard: (spaceSlug: string, msg: string) => void,
  getEngine: (spaceSlug: string, spaceId?: number) => BoardAgentEngine,
  onSecureChange: (status: SecureStoreStatus) => void,
  access: ChannelAccess,
  vault: Omit<DaemonVault, 'keys' | 'runnerStore'>,
  localAiTags: LocalAiTags,
  /** The engines Factiii's AI features run on (vault/aiPrompt.ts). */
  aiEngines: AiPromptEngines,
  runnerParts: PartsManager,
  cliSignins: CliSignins,
  keepAwake: KeepAwake,
  nuke: DaemonNuke,
  gitConnections: GitConnectionsHost,
  /** The owner's Remote connections, bound to this link (its `you`). */
  connections: {
    connections: () => ReturnType<RunnerConnectionsHost['connections']>;
    logs: RunnerConnectionsHost['logs'];
  },
  /** The runner's Activity (activity/daemonActivity.ts). */
  activity: ActivityHost,
  /** The Vault mailbox of secure chat (mail/daemonMail.ts). */
  mail: DaemonMail
): Promise<void> {
  let msg: DispatchMessage;
  try {
    msg = JSON.parse(raw) as DispatchMessage;
  } catch {
    return;
  }

  if (msg.type !== 'dispatch') return;

  const { action, payload, requestId } = msg;
  const ts = () => new Date().toLocaleTimeString();
  const sendResult = (res: ResultMessage) =>
    sendToChannel(JSON.stringify(res));

  // First, before any role or board check: the password never passes through
  // the server, and a relayed link is the server. The client picks the relay
  // on its own when WebRTC fails, so the user may not know they are on one.
  const relayRefusal = relaySecretsRefusal(transport, action, payload);
  if (relayRefusal) {
    console.warn(`[${ts()}] ⃠ ${action} refused on a relayed link`);
    sendResult({
      type: 'result',
      requestId,
      error: relayRefusal,
      code: RELAY_REFUSES_SECRETS
    });
    return;
  }

  // The Vault mailbox is runner-wide and has its own rules (mail/daemonMail.ts):
  // answered before the per-board gate, since a sender has no board here.
  if (MAIL_ACTIONS.has(action)) {
    try {
      sendResult({ type: 'result', requestId, result: mail.handle(action, payload, scope) });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`[${ts()}] ✗ ${action} refused: ${message}`);
      sendResult({ type: 'result', requestId, error: message });
    }
    return;
  }

  // The Vault is runner-wide and has its own members (shared/vault-core/access.ts), so it
  // is answered before the per-board gate: a vault member may have no board.
  if (STORE_ACTIONS.has(action)) {
    try {
      const result = await vault.handle(action, payload, scope, transport);
      sendResult({ type: 'result', requestId, result });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`[${ts()}] ✗ ${action} FAILED: ${message}`);
      sendResult({
        type: 'result',
        requestId,
        error: message,
        // A locked Vault says so in a code the app acts on (Unlock).
        ...(isVaultLocked(message) ? { code: VAULT_LOCKED_CODE } : {})
      });
    }
    return;
  }

  // Nuke: the whole runner, so runner-wide and the owner's alone, by id,
  // on a direct link, with the phrase exactly as typed (daemonNuke.ts checks
  // all three again, whatever the app showed).
  if (action === 'runnerNuke') {
    try {
      const result = await nuke.handle(payload, scope, transport);
      if (result.started) console.warn(`[${ts()}] ⚠ runner nuke started by ${scope.name}`);
      sendResult({ type: 'result', requestId, result });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`[${ts()}] ✗ ${action} FAILED: ${message}`);
      sendResult({ type: 'result', requestId, error: message });
    }
    return;
  }

  // Scan this computer (machineScan.ts): runner-wide, the owner's alone, on a
  // direct link (the relay was refused above). Read-only; the report goes back
  // to the app and nowhere else.
  if (action === 'machineScan') {
    try {
      if (scope.role !== 'owner') {
        throw new Error('Only the owner of this runner can scan its computer.');
      }
      const result = await scanMachine(defaultScanDeps(hostname()));
      console.log(`[${ts()}] ✓ machineScan for ${scope.name}`);
      sendResult({ type: 'result', requestId, result });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`[${ts()}] ✗ ${action} FAILED: ${message}`);
      sendResult({ type: 'result', requestId, error: message });
    }
    return;
  }

  // Move to a new runner (migrate.ts): every board's secrets and the
  // machine's servers, so runner-wide and the owner's alone, on a direct
  // link (the relay was refused above).
  if (MIGRATE_ACTIONS.has(action)) {
    try {
      if (scope.role !== 'owner') {
        throw new Error('Only the owner of this runner can move it.');
      }
      const result = await handleMigrateAction(action, payload);
      console.log(`[${ts()}] ✓ ${action} for ${scope.name}`);
      sendResult({ type: 'result', requestId, result });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`[${ts()}] ✗ ${action} FAILED: ${message}`);
      sendResult({ type: 'result', requestId, error: message });
    }
    return;
  }

  // Keep-awake: the machine's sleep, so runner-wide and the owner's alone,
  // whichever board asks.
  if (action === 'keepAwakeSet') {
    try {
      if (scope.role !== 'owner') {
        throw new Error('Only the owner of this runner can keep it awake.');
      }
      const parsed = keepAwakeSetSchema.safeParse(payload ?? {});
      if (!parsed.success) {
        throw new Error('Keep-awake needs on, and until (a time, or null).');
      }
      const result = keepAwake.set(parsed.data);
      sendResult({ type: 'result', requestId, result });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`[${ts()}] ✗ ${action} FAILED: ${message}`);
      sendResult({ type: 'result', requestId, error: message });
    }
    return;
  }

  // Server > Stays up by itself: a setting of the machine its user may
  // change (Tailscale), so runner-wide and the owner's alone.
  if (action === 'readinessSet') {
    try {
      if (scope.role !== 'owner') {
        throw new Error('Only the owner of this runner can change its Mac.');
      }
      const { id, fix } = (payload ?? {}) as { id?: unknown; fix?: unknown };
      if (typeof id !== 'string' || typeof fix !== 'boolean') {
        throw new Error('Say which check (id) and fix: true or false.');
      }
      const result = await readinessSet(run, id, fix);
      console.log(`[server] ${id} ${fix ? 'on' : 'off'}: ${result.ok ? 'done' : 'failed'} (by ${scope.name})`);
      sendResult({ type: 'result', requestId, result });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`[${ts()}] ✗ ${action} FAILED: ${message}`);
      sendResult({ type: 'result', requestId, error: message });
    }
    return;
  }

  // Software > "Update automatically": the runner's own automatic update,
  // so runner-wide and the owner's alone, whichever board asks. The same
  // setting `factiii-runner update auto on|off` writes (updateSafety.ts).
  if (action === 'autoUpdateGet' || action === 'autoUpdateSet') {
    try {
      if (scope.role !== 'owner') {
        throw new Error('Only the owner of this runner can change how it updates.');
      }
      let result;
      if (action === 'autoUpdateSet') {
        const parsed = autoUpdateSetSchema.safeParse(payload ?? {});
        if (!parsed.success) throw new Error('Say auto: true or false.');
        result = setAutoUpdate(CONFIG_DIR, parsed.data.auto);
        console.log(
          `[update] automatic updates ${parsed.data.auto ? 'on' : 'off'} (by ${scope.name})`
        );
      } else {
        result = readAutoUpdateState(CONFIG_DIR);
      }
      sendResult({ type: 'result', requestId, result });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`[${ts()}] ✗ ${action} FAILED: ${message}`);
      sendResult({ type: 'result', requestId, error: message });
    }
    return;
  }

  // Oakbox > Account > Backend's models (localAiTags.ts): runner-wide, so
  // before the per-board gate, and the owner's alone. The relay was refused
  // above.
  if (LOCAL_AI_ACTIONS.has(action)) {
    try {
      if (scope.role !== 'owner') {
        throw new Error('Only the owner of this runner can manage its models.');
      }
      let result: unknown;
      if (action === 'localAiAct') result = await localAiTags.act(payload);
      else if (action === 'localAiSearch') result = await localAiTags.search(payload);
      else result = await localAiTags.list();
      sendResult({ type: 'result', requestId, result });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`[${ts()}] ✗ ${action} FAILED: ${message}`);
      sendResult({ type: 'result', requestId, error: message });
    }
    return;
  }

  // Factiii's AI features on this runner (vault/aiPrompt.ts): runner-wide,
  // the owner's alone, on their own Claude, Codex or Ollama. The relay was
  // refused above (RUNNER_AI_ACTIONS).
  if (RUNNER_AI_ACTIONS.has(action)) {
    try {
      if (scope.role !== 'owner') {
        throw new Error('Only the owner of this runner can run AI on it.');
      }
      // aiPromptInfo: which engines read images, before an image is sent.
      const result =
        action === 'aiPromptInfo'
          ? await aiPromptInfo(aiEngines, payload)
          : await trackedAiPrompt(aiEngines, payload, scope, activity);
      sendResult({ type: 'result', requestId, result });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`[${ts()}] ✗ ${action} FAILED: ${message}`);
      sendResult({ type: 'result', requestId, error: message });
    }
    return;
  }

  // The runner's parts with no board: Oakbox > Account > Backend's Setup,
  // which has none to name. The same manager every board's engine asks, and
  // the owner's alone there too (OWNER_ONLY_ACTIONS). A board's own ask
  // still goes through its engine below.
  if ((action === 'partsList' || action === 'partsAct') && !msg.spaceSlug) {
    try {
      if (scope.role !== 'owner') {
        throw new Error('Only the owner of this runner can set it up.');
      }
      const result =
        action === 'partsAct' ? await runnerParts.act(payload) : await runnerParts.list();
      sendResult({ type: 'result', requestId, result });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`[${ts()}] ✗ ${action} FAILED: ${message}`);
      sendResult({ type: 'result', requestId, error: message });
    }
    return;
  }

  // The runner's Activity (activity/): its AI jobs, logs, Stop and History.
  // Runner-wide whether or not a board is named: the owner sees every job, a
  // member at Shell their boards' (activity/access.ts). A log is refused on
  // the relay above (relaySecretsRefusal), and a Vault job is left out of
  // every answer on the relay (daemonActivity.ts).
  if (RUNNER_ACTIVITY_ACTIONS.has(action)) {
    try {
      const result = await activity.handle(action, payload, scope, transport);
      sendResult({ type: 'result', requestId, result });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`[${ts()}] ✗ ${action} FAILED: ${message}`);
      sendResult({ type: 'result', requestId, error: message });
    }
    return;
  }

  // Remote connections (runnerConnections.ts): who is linked, terminals other
  // people started, the embedder, services, public links, and one of their
  // logs. Runner-wide whether or not a board is named, and the owner's alone
  // (OWNER_ONLY_ACTIONS). The relay may carry both: a terminal's output
  // already does.
  if (action === 'runnerConnections' || action === 'runnerLogs') {
    try {
      if (scope.role !== 'owner') {
        throw new Error('Only the owner of this runner can see this.');
      }
      const result =
        action === 'runnerLogs'
          ? await connections.logs(payload)
          : await connections.connections();
      sendResult({ type: 'result', requestId, result });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`[${ts()}] ✗ ${action} FAILED: ${message}`);
      sendResult({ type: 'result', requestId, error: message });
    }
    return;
  }

  // The runner's Git connections (gitConnections.ts): Status > Git. Runner-
  // wide whether or not a board is named, and the owner's alone
  // (OWNER_ONLY_ACTIONS). A pasted token was refused on the relay above.
  if (action === 'gitConnections' || action === 'gitConnectionAct') {
    try {
      if (scope.role !== 'owner') {
        throw new Error(
          'Only the owner of this runner can manage its Git connections.'
        );
      }
      const result =
        action === 'gitConnectionAct'
          ? await gitConnections.act(
              payload as BoardAgentActionMap['gitConnectionAct']['payload']
            )
          : gitConnections.state();
      sendResult({ type: 'result', requestId, result });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`[${ts()}] ✗ ${action} FAILED: ${message}`);
      sendResult({ type: 'result', requestId, error: message });
    }
    return;
  }

  // Claude's and Codex's sign-ins with no board: Oakbox > Account > Backend's
  // (cliSignins.ts). The owner's alone, and only on a direct link: Claude's
  // carries the code that signs the machine in. A board's own sign-in still
  // goes through its engine below, as factiii.com sends it.
  if (RUNNER_SIGNIN_ACTIONS.has(action) && !msg.spaceSlug) {
    try {
      if (transport === 'socket') {
        sendResult({
          type: 'result',
          requestId,
          error: RELAY_SIGNIN_REFUSAL,
          code: RELAY_REFUSES_SECRETS
        });
        return;
      }
      if (scope.role !== 'owner') {
        throw new Error('Only the owner of this runner can sign it in.');
      }
      let result: unknown;
      if (action === 'cliSignins') result = await cliSignins.status();
      else if (action === 'claudeLoginStart') result = await cliSignins.claudeStart();
      else if (action === 'claudeLoginCode') result = cliSignins.claudeCode(payload);
      else if (action === 'codexLoginStart') result = await cliSignins.deviceStart('codex');
      else if (action === 'deviceLoginStart')
        result = await cliSignins.deviceStart(signinCli(payload));
      else if (action === 'claudeLoginCancel') result = await cliSignins.cancel('claude');
      else if (action === 'codexLoginCancel') result = await cliSignins.cancel('codex');
      else if (action === 'deviceLoginCancel') result = await cliSignins.cancel(signinCli(payload));
      else if (action === 'claudeLogout') result = await cliSignins.signOut('claude');
      else if (action === 'cliLogout') {
        const cli = (payload as { cli?: unknown } | null)?.cli;
        if (!isAgentProvider(cli)) throw new Error('Unknown CLI.');
        result = await cliSignins.signOut(cli);
      } else result = await cliSignins.signOut('codex');
      sendResult({ type: 'result', requestId, result });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`[${ts()}] ✗ ${action} FAILED: ${message}`);
      sendResult({ type: 'result', requestId, error: message });
    }
    return;
  }

  // Credential-store ops are runner-wide, so they run before the per-board
  // gate — and are owner-only, since the store spans every board: a shared
  // member must not read another board's settings (secureActions.ts).
  if (SECURE_ACTIONS.has(action)) {
    try {
      if (scope.role !== 'owner') {
        throw new Error(
          'Only the owner of this runner can manage its credential store.'
        );
      }
      // What follows an unlock (the console, the clients) is the unlock
      // watch's to do, since it also has to follow one done outside the app.
      const status = runSecureAction(action, payload);
      sendResult({ type: 'result', requestId, result: status });
      if (action !== 'secureStatus') onSecureChange(status);
    } catch (err) {
      // Carry the remedy with the failure - "no keyring" is only actionable
      // if the caller also learns which package installs one.
      const message = err instanceof Error ? err.message : String(err);
      const fix = err instanceof SecureStoreError ? err.fix : '';
      sendResult({
        type: 'result',
        requestId,
        error: fix ? `${message}\n\n${fix}` : message
      });
    }
    return;
  }

  // What this channel may do on this board (runner-access.ts): a member gets
  // what the owner's level for them gives there, never a setting of the
  // runner. A board the server did not name, or one with no grant, is None.
  const level = access.level(scope, msg.spaceSlug);

  // Reject any board-scoped action for a board this channel has nothing on —
  // a member can only drive the boards the owner gave them a level on.
  if (level === 'none' && action !== 'runnerAccessGet') {
    console.warn(`[${ts()}] ⃠ ${action} denied for board "${describeBoard(CONFIG_DIR, msg.spaceSlug)}"`);
    const denied: ResultMessage = {
      type: 'result',
      requestId,
      error: 'Not authorized for this board on this runner'
    };
    sendToChannel(JSON.stringify(denied));
    return;
  }

  if (!actionAllowed(level, action)) {
    console.warn(`[${ts()}] ⃠ ${action} refused for a ${level} channel`);
    sendResult({ type: 'result', requestId, error: refusal(action) });
    return;
  }

  // With the ops user on, the store's files are not this user's to read: the
  // engine sends the Secrets tab's actions to the ops half instead (shared
  // ops-store-actions.ts), so nothing is refused here.

  // The levels are the runner's, not an engine's: answered here.
  if (action === 'runnerAccessGet' || action === 'runnerAccessSet') {
    try {
      if (action === 'runnerAccessSet') {
        access.set(msg.spaceSlug, payload, channelContext(scope));
      }
      sendResult({
        type: 'result',
        requestId,
        // The Shell picker's copy follows the ops user (.specs/ops-user.md)
        // and the AI account (.specs/ai-account.md): the store socket is
        // only set when this runner runs in an enabled AI account.
        result: {
          ...access.state(scope, msg.spaceSlug),
          opsUser: opsEnabled(),
          aiUser: aiAccountStoreSocket() !== null
        }
      });
    } catch (err) {
      sendResult({
        type: 'result',
        requestId,
        error: err instanceof Error ? err.message : String(err)
      });
    }
    return;
  }

  // The owner's vault backups are runner-wide too, and belong to no board
  // (authenticatorBackupStore.ts): they come with an empty board, on which only the
  // owner has a level. OWNER_ONLY_ACTIONS already turned a member away above,
  // whatever their level; the role is checked again here so this branch never
  // depends on that list staying complete.
  if (AUTHENTICATOR_BACKUP_ACTIONS.has(action)) {
    try {
      if (scope.role !== 'owner') {
        throw new Error(
          'Only the owner of this runner can reach its vault backups.'
        );
      }
      const result = runAuthenticatorBackupAction(authenticatorBackups, action, payload);
      // One line per package, not per chunk: a full-size one is over a
      // thousand writes.
      if (action === 'vaultBackupWrite') {
        const { name } =
          result as BoardAgentActionMap['vaultBackupWrite']['result'];
        if (name) console.log(`[${ts()}] ✓ vault backup stored: ${name}`);
      }
      if (action === 'vaultBackupDelete') {
        console.log(`[${ts()}] ✓ vault backup deleted`);
      }
      sendResult({ type: 'result', requestId, result });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`[${ts()}] ✗ ${action} FAILED: ${message}`);
      sendResult({ type: 'result', requestId, error: message });
    }
    return;
  }

  // One person at a time on the video stream. Decided here, in the runner: a
  // second viewer is refused before the engine hears of it.
  const screenRequest = screenUse(action);
  if (screenRequest) {
    const decision = access.screen(scope, msg.spaceSlug, screenRequest);
    if (!decision.run) {
      sendResult(
        decision.refusal
          ? { type: 'result', requestId, error: decision.refusal }
          : { type: 'result', requestId }
      );
      return;
    }
  }

  const engine = getEngine(msg.spaceSlug, msg.spaceId);

  // A pointer over the browser panel is an event per move, hover included:
  // logged, it would be most of the runner's log.
  const quiet = action === 'browserInput';
  if (!quiet) console.log(`[${ts()}] ← ${action} (${requestId})`);

  const askLogSender = (entry: { type: string; content: string }) => {
    const event: EventMessage = {
      type: 'event',
      spaceSlug: msg.spaceSlug,
      event: `board-agent:${msg.spaceSlug}:log`,
      payload: entry
    };
    broadcastToBoard(msg.spaceSlug, JSON.stringify(event));
  };

  // Ask Board is an `ask` job in the runner's Activity: its question and
  // streamed answer are its log, and Stop ends its CLI.
  const askJob = action === 'ask' ? startAskJob(activity, engine, msg.spaceSlug, payload, scope) : null;
  const askJobLog = askJob ? askLogLine() : null;
  const logSender =
    askJob && askJobLog
      ? (entry: { type: string; content: string }) => {
          askJob.log(askJobLog(entry));
          askLogSender(entry);
        }
      : askLogSender;

  try {
    const result = await engine.dispatch(
      action,
      payload as BoardAgentActionMap[typeof action]['payload'],
      logSender,
      channelContext(scope, access.dangerous(scope, msg.spaceSlug))
    );
    askJob?.end('done');
    if (!quiet) console.log(`[${ts()}] → ${action} OK`);
    const response: ResultMessage = {
      type: 'result',
      requestId,
      result: holderSessionView(action, result, engine, scope)
    };
    sendToChannel(JSON.stringify(response));
  } catch (err) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    console.error(`[${ts()}] ✗ ${action} FAILED: ${errorMsg}`);
    askJob?.end('failed', errorMsg);
    if (screenRequest?.use === 'attach') {
      access.screenFailed(scope, screenRequest.kind);
    }
    const response: ResultMessage = {
      type: 'result',
      requestId,
      error: errorMsg
    };
    sendToChannel(JSON.stringify(response));
  }
}

