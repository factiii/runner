import { vaultFolderSchema } from '../validators/runnerVault';
import type {
  RunnerAuditRow,
  RunnerChangeSet,
  RunnerFileChange,
  RunnerStoreName,
  RunnerVaultFile
} from './electron';

// Files on the Runners page (.specs/runner-chat-files.md), web and phone.

/** The store switch, in order: the owner's Vault, then Runner Cloud. */
export const RUNNER_FILE_STORES: readonly RunnerStoreName[] = [
  'vault',
  'runner'
];

/** What a folder Chat is open on: a folder, or one file in it ("Ask about
 *  this file"). */
export type FolderChatTarget = {
  folder: string;
  file?: { id: string; name: string };
};

/** A typed name or folder (slashes make subfolders), cleaned by the store's
 *  name rule (vaultFolderSchema), or null when it breaks it. An empty one is
 *  '' (the top of the store, for a move) when `allowEmpty`. */
export const typedPath = (value: string, allowEmpty = false): string | null => {
  if (value.trim() === '') return allowEmpty ? '' : null;
  const parsed = vaultFolderSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
};

const inFolder = (path: string, folder: string): string =>
  path.startsWith(`${folder}/`) ? path.slice(folder.length + 1) : path;

/** A cited file under an answer: its path in the folder, and the pages the
 *  answer cites where the file's text has pages. */
export const sourceLabel = (
  source: Pick<RunnerVaultFile, 'name' | 'pages'>,
  folder: string
): string => {
  const name = inFolder(source.name, folder) || source.name;
  if (!source.pages?.length) return name;
  return `${name} · ${source.pages.length === 1 ? 'page' : 'pages'} ${source.pages.join(', ')}`;
};

/** A folder chat's work line once a question waits for the owner, and the
 *  one for an ask the runner refused (the runner's askTools.ts writes both). */
export const CHANGES_ASKED_STEP = 'Waiting for your OK…';
export const CHANGES_NOT_ASKED_STEP = 'Could not ask for those changes';
/** Under an answer whose ask was refused: whatever the model wrote, nothing
 *  waits. */
export const CHANGES_NOT_ASKED_NOTE =
  'No file change is waiting for your OK. The runner refused what the AI asked for, and nothing has changed.';
export const changesNotAsked = (steps: string[]): boolean =>
  steps.includes(CHANGES_NOT_ASKED_STEP) && !steps.includes(CHANGES_ASKED_STEP);

const CHANGE_WORDS: Record<RunnerFileChange['op'], string> = {
  draft: 'draft written',
  rename: 'renamed',
  move: 'moved',
  remove: 'moved to Removed',
  edit: 'replaced',
  kept: 'earlier copy kept in Removed'
};

/** The "What changed" card's counts by kind: "2 renamed, 1 moved to
 *  Removed". */
export const changeCounts = (rows: RunnerFileChange[]): string => {
  const counts = new Map<string, number>();
  for (const row of rows) {
    counts.set(CHANGE_WORDS[row.op], (counts.get(CHANGE_WORDS[row.op]) ?? 0) + 1);
  }
  return [...counts].map(([word, n]) => `${n} ${word}`).join(', ');
};

/** One row under the card's fold: where the file was and where it is. */
export const changeRowText = (row: RunnerFileChange, folder: string): string =>
  row.from === null
    ? `New: ${inFolder(row.path, folder)}`
    : `${inFolder(row.from, folder)} → ${inFolder(row.path, folder)}`;

/** What a set that is neither waiting nor applied says. */
export const CHANGE_STATUS_TEXT: Partial<
  Record<RunnerChangeSet['status'], string>
> = {
  refused: 'You said no. Nothing was changed.',
  undone: 'Undone. The files are back where they were.',
  expired: 'Nobody answered for a day, so nothing was changed.'
};

/** Shown to someone let in, who may not approve. */
export const CHANGE_OWNER_WAIT = 'Only the owner of this computer can say yes.';

/** A store's audit log as a CSV file, made on the owner's device. */
export const auditCsv = (rows: RunnerAuditRow[]): string => {
  const cell = (value: string | number | null) => {
    const text = value === null ? '' : String(value);
    // A leading =, +, - or @ would run as a formula in a spreadsheet.
    const safe = /^[=+\-@]/.test(text) ? `'${text}` : text;
    return `"${safe.replace(/"/g, '""')}"`;
  };
  return [
    'When,Who,User id,What,File,Result,AI,Model,Chat',
    ...rows.map((row) =>
      [
        row.at,
        row.who,
        row.userId,
        row.action,
        row.path,
        row.result,
        row.engine,
        row.model,
        row.chatId
      ]
        .map(cell)
        .join(',')
    )
  ].join('\n');
};
