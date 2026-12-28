import { z } from 'zod';

// The AI account (.specs/ai-account.md) as the runner and Factiii Desktop
// both read it: the setting's file and shape, and the commands desktop.sock
// takes. The runner writes the file (apps/runner/src/aiAccount/settings.ts).

export const AI_ACCOUNT_FILE = 'ai-account.json';

/** Off: `enabled` false. On: `enabled` true. Moved: on with `migratedAt`
 *  (the person's copy). The AI account's own copy is on with `ownerUid`. */
export const aiAccountSettingsSchema = z.object({
  enabled: z.boolean().catch(false),
  /** The person's uid: set in the AI account's copy only. */
  ownerUid: z.number().int().positive().optional().catch(undefined),
  /** When "Move this runner to the AI account" ran (the person's copy):
   *  "Remove old copies" is offered only then. */
  migratedAt: z.string().optional().catch(undefined)
});

export type AiAccountSettings = z.infer<typeof aiAccountSettingsSchema>;

export const AI_ACCOUNT_OFF: AiAccountSettings = { enabled: false };

/** The file's text parsed; anything unreadable is OFF. */
export function parseAiAccountSettings(text: string): AiAccountSettings {
  try {
    const parsed = aiAccountSettingsSchema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : AI_ACCOUNT_OFF;
  } catch {
    return AI_ACCOUNT_OFF;
  }
}

/** The file's text, as every writer writes it. */
export const aiAccountSettingsText = (settings: AiAccountSettings): string =>
  `${JSON.stringify(aiAccountSettingsSchema.parse(settings), null, 2)}\n`;

type Flag = 'bool' | 'value';

/** Each runner command desktop.sock takes, by its words, and the flags it
 *  may pass. `desktop`: Factiii Desktop sends it there when the AI account
 *  is on; the rest are the runner's own calls. */
export const DESKTOP_SOCKET_COMMANDS: { words: string[]; flags: Record<string, Flag>; desktop?: true }[] = [
  { words: ['--version'], flags: {} },
  { words: ['status'], flags: { '--json': 'bool' }, desktop: true },
  { words: ['doctor'], flags: { '--json': 'bool', '--no-fix': 'bool' }, desktop: true },
  { words: ['connect'], flags: { '--name': 'value', '--server': 'value', '--json': 'bool' }, desktop: true },
  { words: ['nuke'], flags: { '--confirm': 'value' }, desktop: true },
  { words: ['service', 'status'], flags: { '--json': 'bool' }, desktop: true },
  // The runner child of `ai-account serve`, stopped and started by the
  // person's `ai-account off`/`on`: rollback after a move (migrate.ts).
  { words: ['service', 'stop'], flags: {} },
  { words: ['service', 'start'], flags: {} },
  // Its tokens back to the person's copy once stopped (serve.ts).
  { words: ['service', 'hand-back'], flags: {} }
];
