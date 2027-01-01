import { z } from 'zod';

import { MAX_TRANSCRIPT_CHARS } from '../domains/mediaTranscript';
import {
  MAX_VAULT_FILE_BYTES,
  VAULT_SEARCH_MIN_CHARS
} from '../domains/oakbox';
import {
  COMPOSE_MAX_AUDIO,
  COMPOSE_MAX_CLIPS,
  COMPOSE_MAX_FADE_SECONDS,
  COMPOSE_MAX_SECONDS,
  COMPOSE_MAX_VOLUME,
  SHAPE_MAX_PART,
  SHAPE_OUT_OF_RANGE,
  shapeAllowed,
  TRANSITION_SECONDS,
  TRANSITIONS,
  VERTICAL_MODES
} from '../domains/recordingCompose';
import {
  COMPOSE_MAX_OVERLAYS,
  OVERLAY_MAX_FADE_SECONDS,
  OVERLAY_SHAPES,
  OVERLAY_WIDTH
} from '../domains/recordingOverlays';
import {
  COMPOSE_MAX_MARKS,
  MARK_MAX_CHARS,
  MARK_MAX_FADE_SECONDS,
  MARK_SIZE,
  STICKERS,
  TEXT_ALIGNS
} from '../domains/recordingText';
import { AI_CLIS } from './aiSource';
import {
  claudeAskSettingsSchema,
  codexAskSettingsSchema,
  grokAskSettingsSchema
} from './oakboxBackend';

// A runner Vault's actions (.specs/runner-vault.md "Actions"): checked on the
// runner before anything touches its database or disk, and used by the
// client to build the same payloads.

/** Raw bytes per write and per read: the vault backup's sizes, for its
 *  reasons (one ~512K-character frame; the relay drops a packet over 1 MB). */
export const RUNNER_VAULT_WRITE_CHUNK_BYTES = 384 * 1024;
export const RUNNER_VAULT_READ_CHUNK_BYTES = 512 * 1024;
/** The most base64 one write may carry: twice the chunk, as the backup. */
const WRITE_MAX_CHARS =
  Math.ceil((RUNNER_VAULT_WRITE_CHUNK_BYTES * 2 * 4) / 3) + 4;
const MAX_PAGE = 200;
/** A path a person typed or a folder gave: folders and all. */
const MAX_NAME_CHARS = 1024;

const uploadId = z.string().uuid();

/** Which of a runner's two stores an action acts on (.specs/runner-vault.md
 *  "Two stores"): the Vault (Local AI only) or Runner (outside AI
 *  allowed). Every action's payload may carry it; none is the Vault, so an
 *  app from before Runner keeps working. */
export const RUNNER_STORES = ['vault', 'runner'] as const;
export const runnerStoreSchema = z.enum(RUNNER_STORES);

/** The runner's refusal of any engine but Ollama on a request that reads the
 *  Vault (.specs/vault.md "Which AI reads which store"): Ask, Categorize and
 *  the turn's MCP server. One string the app matches (`isVaultOllamaOnly`),
 *  as `AI_NO_CLI_SIGNED_IN` is. */
export const VAULT_OLLAMA_ONLY =
  'Your Vault is read by Local AI on this runner only, never by Claude or Codex. They read Runner. Pick a Local AI model to ask about your Vault.';

/** Is this error the runner's Vault refusal? */
export const isVaultOllamaOnly = (
  message: string | null | undefined
): boolean => message?.startsWith(VAULT_OLLAMA_ONLY) ?? false;

/** The runner's other refusals about its two stores, said by the runner
 *  (shared/vault-core/access.ts, shared/vault-core/runnerCloudSeal.ts) and matched by the apps
 *  (`friendlyStoreError`, helpers/storeErrors.ts), so both read one string. */
/** A member at the Vault (.specs/vault.md rule 2). */
export const VAULT_NEVER_SHARED =
  'This Vault is not shared with you: a Vault is never shared, only its owner opens it.';
/** A store asked for a file it does not hold (the runner's service.ts
 *  NOT_HERE): the app matches it to tell "not in Runner" from a
 *  failure (runnerFileCall). */
export const RUNNER_FILE_NOT_HERE = 'That file is not in this vault.';
/** Claude or Codex asked on a runner with no Runner yet. */
export const NO_RUNNER_STORAGE =
  'This runner has no Runner yet, so Claude and Codex have nothing to read. Add files to Runner first.';
/** Runner's key cannot be read (vault-core's runnerCloudSeal.ts). */
export const RUNNER_CLOUD_KEY_MISSING =
  'This runner cannot read the key its Runner is encrypted with, so Runner is closed. Nothing was deleted.';
/** Runner from before encryption, being encrypted in place. */
export const RUNNER_CLOUD_SEALING =
  'This runner is encrypting its Runner. Try again in a minute.';
/** A file the runner's disk has no room for (vaultUploadStart checks the
 *  free space before a byte is sent). */
export const RUNNER_DISK_FULL =
  'This runner does not have room on its disk for this file.';
/** A recording's trim on the runner needs ffmpeg there
 *  (.specs/screen-recording-places.md → Where a recording is stored). */
export const RUNNER_NO_FFMPEG =
  'This runner cannot trim a recording: ffmpeg is not installed on it.';

/** The `store` a payload names, or null for none. A payload whose `store` is
 *  not one of the two is refused, never read as the Vault. */
export function payloadStore(
  payload: unknown
): (typeof RUNNER_STORES)[number] | null {
  if (!payload || typeof payload !== 'object' || !('store' in payload)) {
    return null;
  }
  const { store } = payload as { store: unknown };
  if (store === undefined) return null;
  return runnerStoreSchema.parse(store);
}
const ticket = z.string().min(1).max(4096);

/** A file's name in a store: its path, folders and all. No control
 *  characters and no `..` segment: the name is a path in the vault's folder
 *  view, never on the runner's disk, but it is shown. */
export const vaultNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(MAX_NAME_CHARS)
  .refine((name) => !/[\u0000-\u001f\u007f]/.test(name), 'Bad file name.')
  .refine((name) => !name.split('/').includes('..'), 'Bad file name.');

/** A folder in a store (.specs/runner-chat-files.md "Folder scope"): a path
 *  prefix under the name rule, without its outer slashes. Folders are only
 *  the paths in files' names. */
export const vaultFolderSchema = vaultNameSchema
  .transform((folder) => folder.replace(/^\/+|\/+$/g, ''))
  .refine((folder) => folder.length > 0, 'Bad folder.');

/** Rename or move files inside one store (vaultRename, owner only): each
 *  file's new path. A folder's rename or move is every file under it. */
export const vaultRenameSchema = z.object({
  renames: z
    .array(z.object({ uploadId, name: vaultNameSchema }))
    .min(1)
    .max(1000)
});

/** A factiii's id: a category Categorize tags a file with. */
const factiiiId = z.number().int().positive();

/** The `vaultFiles` action. */
export const vaultFilesSchema = z.object({
  query: z.string().max(200).optional(),
  // Only the files under this folder, subfolders too (Files on the Runners
  // page, .specs/runner-chat-files.md).
  folder: vaultFolderSchema.optional(),
  limit: z.number().int().min(1).max(MAX_PAGE).optional(),
  before: uploadId.optional(),
  // Only the files Categorize tagged with this category.
  // One of Factiii's (above zero) or one made on the runner (below it).
  factiiiId: z
    .number()
    .int()
    .refine((id) => id !== 0)
    .optional()
});

/** Oakbox's search on a runner: the cloud's file query cap and page size. */
export const vaultSearchSchema = z.object({
  query: z.string().trim().min(VAULT_SEARCH_MIN_CHARS).max(200),
  folder: vaultFolderSchema.optional(),
  limit: z.number().int().min(1).max(MAX_PAGE).optional()
});

/** A recording's words, kept on the runner as its file's rows. */
const recordingTranscriptSchema = z
  .string()
  .trim()
  .min(1)
  .max(MAX_TRANSCRIPT_CHARS)
  .refine((text) => !/[\u0000-\u0008\u000b-\u001f\u007f]/.test(text), {
    message: 'A transcript is plain text.'
  });

const shapePart = z.number().int().min(1).max(SHAPE_MAX_PART);
/** A new video's shape, a ratio (.specs/screen-recording.md → Make a video):
 *  two whole numbers, no wider than 4:1 and no taller than 1:4. Factiii's
 *  server and the runner take the same and refuse anything else. Absent from
 *  an app from before shapes, which sends `vertical` alone. */
export const composeShapeSchema = z
  .object({ w: shapePart, h: shapePart })
  .refine(shapeAllowed, { message: SHAPE_OUT_OF_RANGE });

// The timed words a new video's captions are drawn from, on the clip's own
// file's timeline, heard on the device (.specs/screen-recording.md → Make a
// video).
export const captionSegmentsSchema = z
  .array(
    z.object({
      startSec: z.number().finite().min(0),
      endSec: z.number().finite().min(0),
      text: z
        .string()
        .trim()
        .min(1)
        .max(300)
        .refine((text) => !/[\u0000-\u0008\u000b-\u001f\u007f]/.test(text))
    })
  )
  .max(20_000);

/** What plays between a clip and the next: one of the curated transitions
 *  and how long it runs (.specs/screen-recording.md → Make a video). */
export const composeTransitionSchema = z.object({
  type: z.enum(TRANSITIONS),
  durationSec: z
    .number()
    .min(TRANSITION_SECONDS.min)
    .max(TRANSITION_SECONDS.max)
});

/** A sound on the new video's audio row, but for where its file is: where
 *  it starts in the new video, its loudness and its fades. */
export const composeAudioFields = {
  startSec: z.number().finite().min(0).max(COMPOSE_MAX_SECONDS),
  muted: z.boolean().optional(),
  volume: z.number().min(0).max(COMPOSE_MAX_VOLUME).optional(),
  fadeInSec: z.number().min(0).max(COMPOSE_MAX_FADE_SECONDS).optional(),
  fadeOutSec: z.number().min(0).max(COMPOSE_MAX_FADE_SECONDS).optional()
};
/** An overlay on the new video, but for where its file is
 *  (domains/recordingOverlays.ts): when it shows, its box as parts of the
 *  frame, its shape and look, and a video's own sound. `image`: a still
 *  picture, shown for `lengthSec`. */
export const composeOverlayFields = {
  image: z.boolean().optional(),
  startSec: z.number().finite().min(0).max(COMPOSE_MAX_SECONDS),
  lengthSec: z.number().positive().max(COMPOSE_MAX_SECONDS).optional(),
  x: z.number().min(0).max(1),
  y: z.number().min(0).max(1),
  w: z.number().min(OVERLAY_WIDTH.min).max(OVERLAY_WIDTH.max),
  shape: z.enum(OVERLAY_SHAPES).optional(),
  opacity: z.number().min(0).max(1).optional(),
  border: z.boolean().optional(),
  fadeInSec: z.number().min(0).max(OVERLAY_MAX_FADE_SECONDS).optional(),
  fadeOutSec: z.number().min(0).max(OVERLAY_MAX_FADE_SECONDS).optional(),
  muted: z.boolean().optional(),
  volume: z.number().min(0).max(COMPOSE_MAX_VOLUME).optional()
};
/** A text or a sticker on the new video (domains/recordingText.ts): when
 *  it shows, its corner and size as parts of the frame, its words or its
 *  built-in shape, and its look. */
export const composeMarkSchema = z.object({
  startSec: z.number().finite().min(0).max(COMPOSE_MAX_SECONDS),
  lengthSec: z.number().positive().max(COMPOSE_MAX_SECONDS),
  x: z.number().min(0).max(1),
  y: z.number().min(0).max(1),
  size: z.number().min(MARK_SIZE.min).max(MARK_SIZE.max),
  color: z.string().regex(/^#[0-9a-f]{6}$/i),
  text: z.string().max(MARK_MAX_CHARS),
  sticker: z.enum(STICKERS).optional(),
  outline: z.boolean().optional(),
  background: z.boolean().optional(),
  align: z.enum(TEXT_ALIGNS).optional(),
  fadeInSec: z.number().min(0).max(MARK_MAX_FADE_SECONDS).optional(),
  fadeOutSec: z.number().min(0).max(MARK_MAX_FADE_SECONDS).optional()
});
export const composeMarksSchema = z
  .array(composeMarkSchema)
  .max(COMPOSE_MAX_MARKS);
/** The clips' own loudness while a sound of the audio row plays. */
export const composeDuckSchema = z.number().min(0).max(1);

const recordingTrimSchema = z
  .object({
    startSec: z.number().finite().min(0),
    endSec: z.number().finite().positive()
  })
  .refine((trim) => trim.endSec > trim.startSec, 'Bad trim.');

export const vaultUploadStartSchema = z.object({
  name: vaultNameSchema,
  size: z.number().int().min(0).max(MAX_VAULT_FILE_BYTES),
  contentType: z.string().min(1).max(255),
  // A screen recording posted to this store (.specs/screen-recording-places.md →
  // Where a recording is stored): the words of the part kept, written as the
  // file's own rows so the runner embeds and searches them, and the trim the
  // runner cuts (with its ffmpeg) before the file is stored.
  recording: z
    .object({
      transcript: recordingTranscriptSchema.optional(),
      trim: recordingTrimSchema.optional()
    })
    .optional()
});

/** `vaultTranscript`: an added file's words, following it. */
export const vaultTranscriptSchema = z.object({
  uploadId,
  transcript: recordingTranscriptSchema,
  // The same words in the timed pieces they were heard in, when the device
  // has them: kept for the file's captions.
  cues: captionSegmentsSchema.optional()
});

/** `vaultTranscriptCues`: a stored file's timed lines. */
export const vaultTranscriptCuesSchema = z.object({ uploadId });

export const vaultWriteSchema = z.object({
  ticket,
  offset: z.number().int().min(0),
  content: z.string().max(WRITE_MAX_CHARS),
  last: z.boolean().optional()
});

/** `vaultDownload`: its ticket is redeemed with `vaultRead`. */
export const vaultDownloadSchema = z.object({ uploadId });

export const vaultReadSchema = z.object({
  ticket,
  offset: z.number().int().min(0),
  length: z.number().int().min(1).max(RUNNER_VAULT_READ_CHUNK_BYTES)
});

export const vaultDeleteSchema = z.object({
  uploadIds: z.array(uploadId).min(1).max(1000)
});

/** A Factiii address the runner fetches or sends to: signed, so https only. */
const signedUrl = z.string().url().max(4096).startsWith('https://');

/** A long recording's edit where it is (recordingCopy,
 *  .specs/screen-recording-places.md → Long recordings). A trim is cut only into a
 *  store (a Factiii upload is cut on the server), and the old file is deleted
 *  only once the new one is stored there. */
const recordingFromSchema = z.union([
  z.object({ store: runnerStoreSchema, uploadId }),
  z.object({
    url: signedUrl,
    size: z.number().int().positive().max(MAX_VAULT_FILE_BYTES),
    name: vaultNameSchema,
    contentType: z.string().min(1).max(255)
  })
]);

export const recordingCopySchema = z
  .object({
    from: recordingFromSchema,
    to: z.union([
      z.object({ store: runnerStoreSchema }),
      z.object({
        parts: z
          .array(
            z.object({
              partNumber: z.number().int().min(1).max(10_000),
              url: signedUrl
            })
          )
          .min(1)
          .max(10_000),
        partBytes: z
          .number()
          .int()
          .min(5 * 1024 * 1024)
          .max(512 * 1024 * 1024)
      })
    ]),
    trim: recordingTrimSchema.optional(),
    transcript: recordingTranscriptSchema.optional(),
    deleteSource: z.boolean().optional()
  })
  .refine(
    (copy) =>
      'store' in copy.to ||
      (!copy.trim && !copy.transcript && !copy.deleteSource),
    {
      message:
        'A recording sent to Factiii is cut there, and its old file kept until Factiii has it.'
    }
  )
  .refine((copy) => !copy.deleteSource || 'store' in copy.from, {
    message: 'Only a stored file is deleted.'
  });

export const recordingCopyStatusSchema = z.object({ jobId: z.string().uuid() });

/** A new video made on the runner from earlier recordings
 *  (.specs/screen-recording.md → Make a video): each clip read from a store
 *  or a signed Factiii URL and cut to its trim, joined, laid out vertical and
 *  captioned if asked, and written into a store as a new file. Followed with
 *  `recordingCopyStatus`. */
export const recordingComposeSchema = z.object({
  clips: z
    .array(
      z.object({
        from: recordingFromSchema,
        trim: recordingTrimSchema.optional(),
        captions: captionSegmentsSchema.optional(),
        muted: z.boolean().optional(),
        volume: z.number().min(0).max(COMPOSE_MAX_VOLUME).optional(),
        crop: z.number().min(0).max(1).optional(),
        // Into the next clip; a cut when absent.
        transition: composeTransitionSchema.optional()
      })
    )
    .min(1)
    .max(COMPOSE_MAX_CLIPS),
  // The audio row: sounds mixed under the clips, each read as a clip is.
  audio: z
    .array(
      z.object({
        from: recordingFromSchema,
        trim: recordingTrimSchema.optional(),
        ...composeAudioFields
      })
    )
    .max(COMPOSE_MAX_AUDIO)
    .optional(),
  duck: composeDuckSchema.optional(),
  // The overlay layer: videos and images drawn over the clips, each read as
  // a clip is; later in the list is on top.
  overlays: z
    .array(
      z.object({
        from: recordingFromSchema,
        trim: recordingTrimSchema.optional(),
        ...composeOverlayFields
      })
    )
    .max(COMPOSE_MAX_OVERLAYS)
    .optional(),
  // Text and stickers, drawn over the overlays and under the captions.
  marks: composeMarksSchema.optional(),
  to: z.object({ store: runnerStoreSchema }),
  name: vaultNameSchema,
  vertical: z.boolean(),
  shape: composeShapeSchema.optional(),
  verticalMode: z.enum(VERTICAL_MODES).optional(),
  captions: z.boolean(),
  // The clips' captions are lines already: drawn as sent (captionCues).
  captionLines: z.boolean().optional(),
  transcript: recordingTranscriptSchema.optional()
});

/** Move to… between a runner's two stores (vaultMove). */
export const vaultMoveSchema = z.object({
  uploadIds: z.array(uploadId).min(1).max(100),
  to: runnerStoreSchema
});

/** A OneDrive item id, as Graph gives it. */
const oneDriveItemId = z
  .string()
  .min(1)
  .max(200)
  .regex(/^[A-Za-z0-9!_.-]+$/);

/**
 * OneDrive on the runner (vaultOneDrive, .specs/runner-vault.md "OneDrive on
 * the runner"): the runner borrows the owner's Factiii connection, read-only,
 * and syncs the folders its owner picks into Runner. Owner only, never on the
 * relay.
 */
export const vaultOneDriveSchema = z.discriminatedUnion('op', [
  z.object({ op: z.literal('status') }),
  // connectStart and connectPoll: the device code of runners before
  // 2026-12-05. Still parsed, so an older app is told to update.
  z.object({
    op: z.literal('connectStart'),
    clientId: z.string().regex(/^[0-9a-fA-F-]{36}$/)
  }),
  z.object({ op: z.literal('connectPoll') }),
  z.object({ op: z.literal('disconnect') }),
  z.object({ op: z.literal('browse'), parentId: oneDriveItemId.optional() }),
  z.object({ op: z.literal('sync'), folderId: oneDriveItemId }),
  z.object({ op: z.literal('unsync'), folderId: oneDriveItemId }),
  z.object({ op: z.literal('stop') })
]);

/** OneDrive is connected on Factiii, and the runner borrows that connection
 *  (.specs/runner-vault.md "OneDrive on the runner"). */
export const RUNNER_ONEDRIVE_NOT_CONNECTED =
  'OneDrive is not connected. Connect it on this card.';
export const RUNNER_ONEDRIVE_RECONNECT =
  'Microsoft no longer accepts your OneDrive sign-in. Connect it again.';
/** An older app asked for the device code, which runners no longer use. */
export const RUNNER_ONEDRIVE_CONNECT_ON_FACTIII =
  'Update the app to connect OneDrive: it now connects once, on your account.';
/** Asked of the Vault, whose files never leave the runner. */
export const RUNNER_ONEDRIVE_NO_VAULT =
  'OneDrive syncs into Runner, never the Vault.';
export const RUNNER_ONEDRIVE_BUSY = 'A OneDrive sync is already running.';
/** A synced file is deleted in OneDrive, or by removing its folder. */
export const RUNNER_ONEDRIVE_NO_MOVE =
  'This file is synced from OneDrive, so it stays where its folder is.';

export const vaultShareSetSchema = z.object({
  memberId: z.string().regex(/^\d{1,12}$/),
  shared: z.boolean()
});

/** A question to Ask: the cloud's research reply cap (research.ts). */
const MAX_ASK_CHARS = 1000;
/** One earlier answer the thread carries back. */
const MAX_ANSWER_CHARS = 16_000;
/** The thread a turn carries: enough for a follow-up, never the whole chat. */
const MAX_ASK_HISTORY = 20;
/** Files one question carries: the cloud Ask's cap (MAX_ASK_FILES). */
const MAX_ASK_FILE_IDS = 10;

/** An Ollama tag, as `ollama list` prints it. */
const ollamaModel = z
  .string()
  .regex(/^[a-z0-9][a-z0-9._/-]*(:[a-z0-9._-]+)?$/i)
  .max(200);

/** The categories one run may carry: far over any person's tree, under what
 *  one link message holds. */
const MAX_CATEGORIES = 1000;

/** One category as the run asks about it: a factiii from Factiii's tree
 *  (`oakboxBackend.categories`), its rule (`description`) and requirements. */
const categoryNodeSchema = z.object({
  id: factiiiId,
  slug: z.string().max(200),
  name: z.string().trim().min(1).max(200),
  description: z.string().max(1000).nullable(),
  requirements: z.array(z.string().max(64)).max(32)
});

/** Factiii's category tree as a runner reads it (`oakboxBackend.categories`):
 *  the nodes, which of them are roots, and the edges between them. It comes
 *  with each run or Ask turn that needs it, and is never kept. */
export const runnerCategoryTreeSchema = z.object({
  nodes: z.array(categoryNodeSchema).max(MAX_CATEGORIES),
  roots: z.array(factiiiId).max(MAX_CATEGORIES),
  edges: z
    .array(z.object({ parentId: factiiiId, childId: factiiiId }))
    .max(MAX_CATEGORIES * 4)
});

export type RunnerCategoryTree = z.infer<typeof runnerCategoryTreeSchema>;

/** Oakbox Ask on a runner (.specs/runner-vault-ask.md "Ask with a runner's
 *  model"). `model` is an Ollama tag. */
export const vaultAskSchema = z
  .object({
    engine: z.enum(['ollama', ...AI_CLIS]),
    model: ollamaModel.optional(),
    question: z.string().trim().min(1).max(MAX_ASK_CHARS),
    history: z
      .array(
        z.object({
          role: z.enum(['you', 'answer']),
          text: z.string().max(MAX_ANSWER_CHARS)
        })
      )
      .max(MAX_ASK_HISTORY)
      .optional(),
    chatId: z.string().uuid().optional(),
    // Files added to the question in Ask, by their id in this Vault: read
    // first, whatever the search finds.
    fileIds: z.array(z.string().uuid()).max(MAX_ASK_FILE_IDS).optional(),
    // Claude's, Codex's or Grok's model and effort, from Account > Backend:
    // the engine's own lists only (oakboxBackend.ts).
    cli: z
      .union([
        claudeAskSettingsSchema,
        codexAskSettingsSchema,
        grokAskSettingsSchema
      ])
      .optional(),
    // AI Research's id from Factiii's tree: the tag a note the model keeps
    // this turn carries.
    aiResearchId: factiiiId.nullable().optional(),
    // Factiii's category tree, for the tag and category tools
    // (list_my_tags, search_my_tags, list_my_ontology): the runner keeps only
    // ids. Without it those tools are not offered.
    categories: runnerCategoryTreeSchema.optional(),
    // A folder chat (.specs/runner-chat-files.md): the new chat reads only
    // the files under this folder. A follow-up keeps its chat's own folder,
    // whatever is sent.
    folder: vaultFolderSchema.optional()
  })
  .refine((ask) => ask.engine !== 'ollama' || ask.model, 'Pick a model.')
  .refine(
    (ask) =>
      !ask.cli ||
      (ask.engine === 'claude' &&
        claudeAskSettingsSchema.safeParse(ask.cli).success) ||
      (ask.engine === 'codex' &&
        codexAskSettingsSchema.safeParse(ask.cli).success) ||
      (ask.engine === 'grok' &&
        grokAskSettingsSchema.safeParse(ask.cli).success),
    'Those settings are not for this model.'
  );

export const vaultAskPollSchema = z.object({ askId: z.string().uuid() });
/** Stop a running turn (vaultAskCancel). */
export const vaultAskCancelSchema = vaultAskPollSchema;

/** The owner's answer to a folder chat's question about file changes, or the
 *  undo of an applied set (vaultAskChange). */
export const vaultAskChangeSchema = z.object({
  chatId: z.string().uuid(),
  changeId: z.string().uuid(),
  decision: z.enum(['yes', 'no', 'undo'])
});

/** A store's audit log: a page of it, or clear it (vaultAudit). */
export const vaultAuditSchema = z.object({
  op: z.enum(['list', 'clear']),
  folder: vaultFolderSchema.optional(),
  before: z.number().int().positive().optional(),
  limit: z.number().int().min(1).max(MAX_PAGE).optional()
});

/** One runner Ask chat (vaultChat, vaultChatDelete). */
export const vaultChatSchema = z.object({ chatId: z.string().uuid() });

/** Start Categorize on a runner (.specs/runner-vault-ask.md "Categorize on the
 *  runner"). The tree comes with the run: the runner keeps the tags, never
 *  the tree. `aiResearchId` is the built-in AI Research factiii a Markdown
 *  file carries unless the model says it is not research. */
export const vaultCategorizeStartSchema = z
  .object({
    engine: z.enum(['ollama', ...AI_CLIS]),
    model: ollamaModel.optional(),
    tree: runnerCategoryTreeSchema,
    aiResearchId: factiiiId.nullable()
  })
  .refine((run) => run.engine !== 'ollama' || run.model, 'Pick a model.');

/** The longest reply kept on a runner: ten content rows. */
export const RUNNER_REPLY_MAX_CHARS = 9000;

export const RUNNER_REPOST_MAX_CHARS = 900;

/** A factiii made on a runner (vaultFactiii): its id is always below zero,
 *  and the id Factiii gives it on publish always above. */
const runnerFactiiiId = z.number().int().negative();
export const vaultFactiiiSchema = z.discriminatedUnion('op', [
  z.object({ op: z.literal('list') }),
  z.object({
    op: z.literal('save'),
    id: runnerFactiiiId.optional(),
    name: z.string().trim().min(1).max(100),
    description: z.string().trim().max(1000).nullish()
  }),
  z.object({ op: z.literal('delete'), id: runnerFactiiiId }),
  z.object({
    op: z.literal('tag'),
    id: runnerFactiiiId,
    uploadId,
    on: z.boolean()
  }),
  z.object({
    op: z.literal('published'),
    id: runnerFactiiiId,
    serverId: z.number().int().positive()
  })
]);

/** A post in a store (vaultPost): read its thread, reply, vote, repost. */
const postId = z.string().uuid();
export const vaultPostSchema = z.discriminatedUnion('op', [
  z.object({ op: z.literal('thread'), postId }),
  z.object({
    op: z.literal('reply'),
    postId,
    content: z.string().trim().min(1).max(RUNNER_REPLY_MAX_CHARS)
  }),
  z.object({
    op: z.literal('vote'),
    postId,
    type: z.enum(['UPVOTE', 'DOWNVOTE'])
  }),
  // A repost's words fit one content row, as on Factiii.
  z.object({
    op: z.literal('repost'),
    postId,
    content: z.string().trim().max(RUNNER_REPOST_MAX_CHARS)
  }),
  z.object({ op: z.literal('reposts') }),
  // A reply's or a repost's own words, by whoever wrote it.
  z.object({
    op: z.literal('edit'),
    postId,
    content: z.string().trim().min(1).max(RUNNER_REPLY_MAX_CHARS)
  }),
  z.object({ op: z.literal('delete'), postId })
]);

/** One runner file's page (vaultFilePost). */
export const vaultFilePostSchema = z.object({ uploadId });

/** The text a runner file's page carries: about 40 pages, one link message
 *  well under the relay's 1 MB, the rest a Download away. */
export const RUNNER_FILE_TEXT_CHARS = 100_000;

/** The server's caps on a kept note (vaultSaveResearch.ts): a title, and an
 *  answer long enough to be worth keeping and short enough that a stray
 *  keep is cheap. Past them the model's text is cut, as the server cuts. */
export const RUNNER_NOTE_TITLE_CHARS = 200;
export const RUNNER_NOTE_BODY_CHARS = 20_000;

/** The kept notes, or one of them (vaultNotes). */
export const vaultNotesSchema = z.object({
  noteId: z.string().uuid().optional()
});

export const vaultNoteDeleteSchema = z.object({ noteId: z.string().uuid() });

export type RunnerCategorizePayload = z.infer<
  typeof vaultCategorizeStartSchema
>;

/** 32 bytes in base64: an X25519 public key or the store channel's ticket
 *  key (.specs/ai-account.md "Store channel"). */
const key32Schema = z.string().regex(/^[A-Za-z0-9+/]{43}=$/);

/** Desktop's publish of the store service's keys, under the owner's login;
 *  `publicKey: null` takes them away (the AI account turned off). */
export const runnerStoreKeyPublishSchema = z
  .object({
    runnerId: z.number().int().positive(),
    publicKey: key32Schema.nullable(),
    ticketKey: key32Schema.optional()
  })
  .refine((v) => v.publicKey === null || v.ticketKey !== undefined, {
    message: 'A store key is published with its ticket key.'
  });

/** A device's ask for a store channel ticket for its fresh key. */
export const runnerStoreChannelSchema = z.object({
  runnerId: z.number().int().positive(),
  channelKey: key32Schema
});
