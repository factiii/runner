import { z } from 'zod';

import { usdToTrons } from '../domains/products';
import { isValidTimeZone, TIME_OF_DAY_REGEX } from '../helpers/routineSchedule';

// Inputs for the `routines` router (.specs/routines.md), shared by the server,
// web and mobile, and the runner's routine frames.

/** The prompt, at most: the same ceiling start_session's opening message has
 *  (session-hypervisor.ts MESSAGE_MAX). */
export const ROUTINE_PROMPT_MAX = 20_000;
export const ROUTINE_TITLE_MAX = 80;
/** Routines one person may keep. Each enabled one is a session or an AI call
 *  every day, so a loop that creates them should hit a wall. */
export const ROUTINES_PER_USER_MAX = 25;
/** The Trons one run may spend when its owner set no per-run limit (for
 *  Jon, 2026-12-27): ten cents of AI, so a run's price before it runs reads
 *  "Up to 100,000 Trons", not the million its steps could reach. The server
 *  raises it to one worst-case first step when that is more, so a run can
 *  always start (helpers/routines.ts defaultRunCap). */
export const ROUTINE_DEFAULT_RUN_TRONS = usdToTrons(0.1);

export const routineEngineSchema = z.enum(['RUNNER', 'TRONS']);
export type RoutineEngine = z.infer<typeof routineEngineSchema>;

/** When a finished run notifies its owner. A failure always does; ALWAYS adds
 *  every answer, IMPORTANT only the ones its AI marked important. */
export const routineNotifySchema = z.enum(['ALWAYS', 'IMPORTANT']);
export type RoutineNotify = z.infer<typeof routineNotifySchema>;

const tronCapSchema = z
  .number()
  .int()
  .positive()
  .max(Number.MAX_SAFE_INTEGER)
  .nullable();

const routineFields = {
  title: z.string().trim().min(1).max(ROUTINE_TITLE_MAX),
  prompt: z.string().trim().min(1).max(ROUTINE_PROMPT_MAX),
  engine: routineEngineSchema,
  /** RUNNER: the runner, and the board whose Chat session runs it. */
  runnerId: z.number().int().positive().nullable(),
  spaceSlug: z.string().min(1).max(128).nullable(),
  fallbackToTrons: z.boolean(),
  timeOfDay: z.string().regex(TIME_OF_DAY_REGEX, {
    message: 'Time is HH:MM, 24-hour'
  }),
  timezone: z.string().min(1).max(64).refine(isValidTimeZone, {
    message: 'Unknown time zone'
  }),
  /** 0 = Sunday … 6 = Saturday. */
  daysOfWeek: z.array(z.number().int().min(0).max(6)).max(7),
  enabled: z.boolean(),
  /** No longer read: the caps are the account's (routineSettingsSchema).
   *  Old apps still send them. */
  maxTronsPerRun: tronCapSchema.optional(),
  maxTronsPerDay: tronCapSchema.optional(),
  /** Absent from a client older than it: IMPORTANT. */
  notify: routineNotifySchema.default('IMPORTANT'),
  /** xRead is no longer read: every run may read X, paid in Trons. xWrite:
   *  may post to X as the owner. Absent from an older client: off. */
  xRead: z.boolean().default(false),
  xWrite: z.boolean().default(false),
  /** May post to Factiii as the owner / change the owner's boards (cards).
   *  Absent (an older client): left as they are. */
  factiiiPost: z.boolean().optional(),
  boardWrite: z.boolean().optional(),
  /** May make paid videos (generate_video) into the owner's drafts. Absent
   *  (an older client): left as it is. */
  generateMedia: z.boolean().optional(),
  /** Where a finished answer goes besides History: a post in this space, a
   *  card on this board. Absent: left as they are; null: nowhere. */
  resultSpaceSlug: z.string().min(1).max(128).nullable().optional(),
  resultBoardSlug: z.string().min(1).max(128).nullable().optional()
};

const runnerNeedsBoard = (v: {
  engine?: RoutineEngine;
  runnerId?: number | null;
  spaceSlug?: string | null;
}): boolean => v.engine !== 'RUNNER' || (!!v.runnerId && !!v.spaceSlug);

const RUNNER_NEEDS_BOARD = {
  message: 'A routine on a runner needs the runner and a board',
  path: ['runnerId']
};

export const createRoutineSchema = z
  .object(routineFields)
  .refine(runnerNeedsBoard, RUNNER_NEEDS_BOARD);
export type CreateRoutineInput = z.infer<typeof createRoutineSchema>;

export const updateRoutineSchema = z
  .object({ id: z.number().int().positive(), ...routineFields })
  .refine(runnerNeedsBoard, RUNNER_NEEDS_BOARD);
export type UpdateRoutineInput = z.infer<typeof updateRoutineSchema>;

/** Trons all of a person's routines may spend in one run, and in one UTC day
 *  together. Null per run: the default (ROUTINE_DEFAULT_RUN_TRONS); null per
 *  day: no limit but the balance. */
export const routineSettingsSchema = z.object({
  maxTronsPerRun: tronCapSchema,
  maxTronsPerDay: tronCapSchema
});
export type RoutineSettings = z.infer<typeof routineSettingsSchema>;

export const routineIdSchema = z.object({ id: z.number().int().positive() });

export const routineRunsSchema = z.object({
  routineId: z.number().int().positive(),
  limit: z.number().int().min(1).max(50).default(20)
});

// ── Runner frames ──────────────────────────────────────────────────────────

/** Server → runner, `runner:routine-due`: start a Chat session for this run. */
export const routineDueFrameSchema = z.object({
  runId: z.number().int().positive(),
  routineId: z.number().int().positive(),
  spaceSlug: z.string().min(1).max(128),
  title: z.string().min(1).max(ROUTINE_TITLE_MAX),
  /** The routine's prompt, plus the line on marking an answer important
   *  (ROUTINE_IMPORTANT_HINT) when it notifies only then. */
  prompt: z
    .string()
    .min(1)
    .max(ROUTINE_PROMPT_MAX + 1_000),
  /** The routine owner's user id: the session acts for them. */
  userId: z.number().int().positive()
});
export type RoutineDueFrame = z.infer<typeof routineDueFrameSchema>;

/** The runner's ack: the session it started, or why it could not. */
export const routineDueAckSchema = z.union([
  z.object({ ok: z.literal(true), sessionId: z.string().min(1).max(128) }),
  z.object({ ok: z.literal(false), error: z.string().max(500) })
]);
export type RoutineDueAck = z.infer<typeof routineDueAckSchema>;

/** The most of a session's answer a run keeps. */
export const ROUTINE_OUTPUT_MAX = 20_000;

/** Runner → server, `runner:routine-result`: the session a routine started
 *  has finished. `output` is what the session said last (its summary); a
 *  FAILED result says why in `error`. The server takes it only from the run
 *  owner's runner, for a run still RUNNING with this session. */
export const routineResultFrameSchema = z.object({
  runId: z.number().int().positive(),
  sessionId: z.string().min(1).max(128),
  status: z.enum(['DONE', 'FAILED']),
  output: z.string().max(ROUTINE_OUTPUT_MAX).optional(),
  error: z.string().max(500).optional()
});
export type RoutineResultFrame = z.infer<typeof routineResultFrameSchema>;
