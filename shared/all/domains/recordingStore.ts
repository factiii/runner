import type { AddPlace, OakboxBackend } from '../helpers/oakboxBackend';
import { defaultAddPlace } from '../helpers/oakboxBackend';
import { STORE_MARKS } from '../helpers/vaultSearchMerge';
import type { DataLocation } from '../validators/oakboxBackend';
import type { RunnerStoreName } from './electron';
// Types only: screenRecording.ts reaches validators.ts, which reads this file.
import type { RecordingPostOptions, Trim } from './screenRecording';

// Where a screen recording's video and transcript live
// (.specs/screen-recording-places.md → Where a recording is stored): the standard
// three places of .specs/vault.md, starting on the account's default
// location (`OakboxBackend.defaultLocation`). Pure, for the web, the desktop
// app and the phone alike.
//
// - Factiii: R2, as every recording before; counts against the storage plan.
// - Runner: the owner's runner; free. The post keeps a reference (the
//   runner and the file's id there) and a small poster frame on Factiii, so it
//   renders while the runner is off.
// - Vault: the owner's runner, owner only (Vault rules 2 and 3). No post: the
//   take is a file in the Vault, and nothing of it reaches Factiii's server.

/** One of the three places, in the order every list names them. */
export type RecordingPlace = AddPlace;

export const RECORDING_PLACES: readonly RecordingPlace[] = [
  'cloud',
  'runner',
  'vault'
];

/** Why a place cannot take this recording, in one line under it. */
export const RECORDING_PLACE_NEEDS_RUNNER =
  'Add your computer in Oakbox, Account > Backend, to keep recordings on it.';

/** What each place costs or means, under its name. */
export const RECORDING_PLACE_NOTES: Record<RecordingPlace, string> = {
  cloud: 'Counts against your Factiii storage plan.',
  runner:
    'Free. Plays while your computer is on; a poster frame stays on Factiii.',
  vault:
    'Free. Saved to your Vault with no post. Nothing about it reaches Factiii.'
};

export type RecordingPlaceChoice = {
  place: RecordingPlace;
  /** The store's own name (STORE_MARKS): Factiii, Runner, Vault. */
  label: string;
  note: string;
  /** Why it cannot be picked now; null when it can. */
  disabledReason: string | null;
};

/** Who writes a take's suggested title when it is kept on the runner. */
export const RECORDING_TITLE_NOTE: Record<RunnerStoreName, string> = {
  runner: 'Titled by the Claude or Codex CLI on your computer.',
  vault: 'Titled only by Ollama on your computer, if it is installed.'
};

/** Why a take on the runner has no suggested title. No other AI stands in. */
export const recordingTitleFailed = (
  store: RunnerStoreName,
  reason: string
): string =>
  store === 'vault'
    ? `No title: a Vault recording uses only Ollama on your computer. ${reason}`
    : `No title from your computer's CLI. ${reason}`;

/** The three places for this recording, each with why it cannot be picked
 *  (no computer chosen). Any take can go in the Vault, one that went up to
 *  Factiii while it recorded too: it moves there and its Factiii copy goes
 *  (Jon, 2026-11-27). */
export function recordingPlaceChoices(
  backend: OakboxBackend
): RecordingPlaceChoice[] {
  return RECORDING_PLACES.map((place) => {
    let disabledReason: string | null = null;
    if (place !== 'cloud' && backend.runnerId === null)
      disabledReason = RECORDING_PLACE_NEEDS_RUNNER;
    return {
      place,
      label: STORE_MARKS[place].title,
      note: RECORDING_PLACE_NOTES[place],
      disabledReason
    };
  });
}

const allowed = (backend: OakboxBackend, place: RecordingPlace) =>
  recordingPlaceChoices(backend).some(
    (choice) => choice.place === place && choice.disabledReason === null
  );

/**
 * Where the recording goes: the pick when it can be taken, else the default
 * location, else the place nearest it that can: a runner place with no
 * computer falls back to Factiii.
 */
export function recordingPlaceFor(
  backend: OakboxBackend,
  picked: RecordingPlace | null
): RecordingPlace {
  const can = (place: RecordingPlace) => allowed(backend, place);
  if (picked !== null && can(picked)) return picked;
  const fallback: RecordingPlace[] = [defaultAddPlace(backend), 'runner'];
  return fallback.find(can) ?? 'cloud';
}

/** The recorder's Default menu: the account's default location (the same
 *  setting as Oakbox Account > Backend), where the next take goes. A runner
 *  store only with a computer chosen, as the cards. */
export const recordingDefaultChoices = (
  backend: OakboxBackend
): {
  place: RecordingPlace;
  location: DataLocation;
  label: string;
  disabled: boolean;
}[] =>
  RECORDING_PLACES.map((place) => ({
    place,
    location: LOCATION_OF[place],
    label: STORE_MARKS[place].title,
    disabled: place !== 'cloud' && backend.runnerId === null
  }));

const LOCATION_OF: Record<RecordingPlace, DataLocation> = {
  cloud: 'CLOUD',
  runner: 'RUNNER',
  vault: 'VAULT'
};

/** A take kept outside Factiii never goes up while it records: the bytes would
 *  pass Factiii's servers (.specs/screen-recording.md → Upload while
 *  recording, which is Factiii's). Nor does one while the default is not known
 *  (`null`: not read yet, or the read failed): it is held on the device and
 *  goes up whole at Post if Factiii is picked then. */
export const uploadsWhileRecording = (backend: OakboxBackend | null): boolean =>
  backend !== null && defaultAddPlace(backend) === 'cloud';

/** The runner store a place is, or null for Factiii. */
export const runnerStoreOf = (place: RecordingPlace): RunnerStoreName | null =>
  place === 'cloud' ? null : place;

// ── The post's reference to a file on a runner ──

/** How an Upload row names a recording kept on a runner: `uploadSource`
 *  RUNNER (Runner) or VAULT, and `externalId` `<runnerId>:<fileId>`,
 *  the file's id in that store. */
export type RunnerRecordingRef = {
  runnerId: number;
  store: RunnerStoreName;
  fileId: string;
};

const STORE_OF_SOURCE: Partial<Record<string, RunnerStoreName>> = {
  RUNNER: 'runner',
  VAULT: 'vault'
};

/** Whether an Upload row's file lives on a runner (RUNNER, VAULT): the row's
 *  `key` and its only variant are then the poster frame, not the video. */
export const livesOnRunner = (
  uploadSource: string | null | undefined
): boolean => !!uploadSource && STORE_OF_SOURCE[uploadSource] !== undefined;

/** Why a post holding one is not cross-posted: the other sites fetch the
 *  video by URL from Factiii, which holds only its poster frame. */
export const RUNNER_RECORDING_NOT_CROSSPOSTED =
  'A recording kept on your computer cannot be cross-posted. Keep it on Factiii to share it on other sites.';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const runnerRecordingExternalId = (
  ref: Pick<RunnerRecordingRef, 'runnerId' | 'fileId'>
): string => `${ref.runnerId}:${ref.fileId}`;

/** The reference an Upload row holds, or null when it is not on a runner
 *  (or the id is not one this file made). */
export function parseRunnerRecordingRef(
  uploadSource: string | null | undefined,
  externalId: string | null | undefined
): RunnerRecordingRef | null {
  const store = uploadSource ? STORE_OF_SOURCE[uploadSource] : undefined;
  if (!store || !externalId) return null;
  const at = externalId.indexOf(':');
  if (at < 1) return null;
  const runnerId = Number(externalId.slice(0, at));
  const fileId = externalId.slice(at + 1);
  if (!Number.isSafeInteger(runnerId) || runnerId <= 0 || !UUID.test(fileId))
    return null;
  return { runnerId, store, fileId };
}

/** The Upload source a runner store is written as. */
export const uploadSourceOfStore = (
  store: RunnerStoreName
): 'RUNNER' | 'VAULT' => (store === 'vault' ? 'VAULT' : 'RUNNER');

// ── Playback of a recording kept on a runner ──

/** The words a post shows over its poster frame when the video cannot play
 *  (.specs/screen-recording-places.md → Where a recording is stored). */
export const RUNNER_RECORDING_OFFLINE =
  "This video lives on the poster's computer, which is offline right now.";
export const RUNNER_RECORDING_RETRY = 'Try again';
/** A viewer the runner does not let in: Runner is served to the owner
 *  and the people they share it with, over the direct link. */
export const RUNNER_RECORDING_DIRECT_ONLY =
  "This video lives on the poster's computer and plays over a direct link to it, which you do not have.";
/** The Vault plays for its owner only, and never on the relay. */
export const VAULT_RECORDING_OWNER_ONLY =
  "This video is in the poster's Vault: only they can watch it.";
export const RUNNER_RECORDING_LOADING = 'Opening the video on the computer…';
/** Saving a take to a computer that is not online for its owner. */
export const RECORDING_RUNNER_OFFLINE =
  'Your computer is offline. Turn it on, or keep the recording on Factiii.';

/** Who is watching a runner's recording, and what they get. */
export type RunnerRecordingAccess = 'direct' | 'refused';

/**
 * Whether this viewer can open the recording over a direct link: the owner
 * always (both stores); a member the owner let into Runner for a Runner
 * Factiii file (the runner checks again); nobody else, and never the Vault for
 * anyone but its owner.
 */
export function runnerRecordingAccess(
  ref: RunnerRecordingRef,
  viewer: { isOwner: boolean; reachesRunner: boolean }
): RunnerRecordingAccess {
  if (viewer.isOwner) return 'direct';
  if (ref.store === 'vault') return 'refused';
  return viewer.reachesRunner ? 'direct' : 'refused';
}

/**
 * The name a take kept on the owner's runner is stored under, so Oakbox's
 * Organize (its Factiii / Runner tabs) lists each recording apart, the way a
 * scan is named: "Screen recording 2026-11-11 14.32.07.mp4". Local time, not
 * UTC, so an evening take does not carry tomorrow's date; seconds, since two
 * takes a minute apart are common.
 */
export const runnerRecordingName = (
  extension: string,
  now: Date = new Date()
): string => {
  const pad = (n: number) => String(n).padStart(2, '0');
  const stamp =
    `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ` +
    `${pad(now.getHours())}.${pad(now.getMinutes())}.${pad(now.getSeconds())}`;
  return `Screen recording ${stamp}.${extension}`;
};

const VAULT_TITLE_MAX_CHARS = 80;

/** A Vault take's file name: its title in place of "Screen recording", the
 *  time kept so two takes never share a name. */
export const vaultRecordingName = (title: string, fallback: string): string => {
  const clean = title
    .replace(/[/\\:*?"<>|\p{Cc}]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, VAULT_TITLE_MAX_CHARS);
  return clean ? fallback.replace('Screen recording', clean) : fallback;
};

// ── The poster frame kept on Factiii ──

/** The poster frame's longer side, and its JPEG quality: small enough to be
 *  free in practice, large enough for a feed card. */
export const POSTER_MAX_SIDE = 640;
export const POSTER_JPEG_QUALITY = 0.7;
/** The largest poster the server signs. */
export const POSTER_MAX_BYTES = 300 * 1024;

/** The poster's size for a take of `width` × `height`, never upscaled. */
export function posterSize(
  width: number,
  height: number
): { width: number; height: number } {
  if (width <= 0 || height <= 0) return { width: 0, height: 0 };
  const scale = Math.min(1, POSTER_MAX_SIDE / Math.max(width, height));
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale))
  };
}

// ── The copy saved at Stop ──

/**
 * What a take was saved as without being asked (.specs/screen-recording.md →
 * Saved at Stop): an author-only draft post on Factiii or Runner, or a
 * file in the Vault. Kept with the take in the recorder's state, so leaving
 * the page and coming back finds it saved and never saves it twice. `trim`
 * and the words of the draft are what the copy holds now, to tell an edit
 * made in place from one that needs a new copy.
 */
export type SavedRecording =
  | {
      kind: 'draft';
      place: 'cloud' | 'runner';
      runnerId: number | null;
      postId: string;
      url: string;
      // A Factiii take's upload (null on Runner), and whether the server
      // has prepared it: it cuts a take once, in place, so a Factiii draft
      // not prepared yet still takes a trim without a new copy.
      uploadId: string | null;
      prepared: boolean;
      trim: Trim;
      options: RecordingPostOptions;
    }
  | {
      kind: 'vault';
      place: 'vault';
      runnerId: number;
      fileId: string;
      // "Screen recording <time>.mp4": the title replaces its first words.
      baseName: string;
      name: string;
      trim: Trim;
      title: string;
    };

// ── A recording draft opened again (.specs/screen-recording.md → Drafts) ──

/** The upload of a draft that is a screen recording: one on the owner's
 *  runner, or a Factiii take sent in parts (named by createRecordingUpload's
 *  default). */
export const isRecordingUpload = (upload: {
  name: string | null;
  onRunner?: RunnerRecordingRef;
}): boolean =>
  !!upload.onRunner || /^screen-recording\.(mp4|mov)$/.test(upload.name ?? '');

/** A recording draft (posts.drafts with `recordings`) as the recorder
 *  edits it, or null when it holds no recording. Its trim is the whole of
 *  what it holds now. */
export const savedRecordingOfDraft = <
  U extends { id: string; name: string | null; onRunner?: RunnerRecordingRef }
>(
  post: {
    id: string;
    title?: string | null;
    content?: string | null;
    // The space's slug, as the post DTO carries it.
    space?: string | null;
    uploads?: U[] | null;
  },
  preparedUploadIds: string[],
  url: string
): { saved: SavedRecording; upload: U } | null => {
  const upload = post.uploads?.find(isRecordingUpload);
  if (!upload) return null;
  return {
    upload,
    saved: {
      kind: 'draft',
      place: upload.onRunner ? 'runner' : 'cloud',
      runnerId: upload.onRunner?.runnerId ?? null,
      postId: post.id,
      url,
      uploadId: upload.onRunner ? null : upload.id,
      // Cut on the runner as it was sent; a Factiii take once prepared.
      prepared: !!upload.onRunner || preparedUploadIds.includes(upload.id),
      trim: { start: 0, end: 0 },
      options: {
        title: post.title ?? '',
        content: post.content ?? '',
        spaceSlug: post.space ?? '',
        isPrivate: true
      }
    }
  };
};
