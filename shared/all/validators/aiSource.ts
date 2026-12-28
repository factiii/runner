import { z } from 'zod';

import type { AutoTagChoices } from '../domains/autoTag';

// Where one of Factiii's AI features runs (.specs/ai-source.md):
// - TRONS: Factiii's models on Factiii's server, charged in Trons.
// - RUNNER: the person's own runner, with its signed-in Claude, Codex or Grok
//   CLI.
// - OLLAMA: the person's own runner, with its Ollama model.
// - OPENROUTER: Factiii's server, with the person's own OpenRouter key in
//   place of Factiii's provider keys. No Trons.

export const AI_SOURCES = ['TRONS', 'RUNNER', 'OLLAMA', 'OPENROUTER'] as const;
export const aiSourceSchema = z.enum(AI_SOURCES);
export type AiSource = z.infer<typeof aiSourceSchema>;

/** The CLIs a RUNNER source can name: the runner's signed-in Claude Code,
 *  Codex or Grok (AGENT_PROVIDERS' order). None named lets the runner pick
 *  (Claude, then Codex, then Grok). */
export const AI_CLIS = ['claude', 'codex', 'grok'] as const;
export const aiCliSchema = z.enum(AI_CLIS);
export type AiCli = z.infer<typeof aiCliSchema>;

/** The sources whose model runs on the person's runner, reached from the
 *  client over the direct link, never by the server. */
export const RUNNER_AI_SOURCES = ['RUNNER', 'OLLAMA'] as const;
export const isRunnerAiSource = (
  source: AiSource
): source is (typeof RUNNER_AI_SOURCES)[number] =>
  source === 'RUNNER' || source === 'OLLAMA';

/** The AI actions whose Trons price is read before they run
 *  (`aiPrice.estimate`, Jon 2026-12-27): a dark pattern suggestion, one run
 *  of a routine or a space skill, one research turn, a recording's title,
 *  one applied pitch Slide or Deck AI change.
 *  The AI chat's price is `aiChat.estimate`, which reads the page it is
 *  on. */
export const AI_PRICE_FEATURES = [
  'darkPatternSuggest',
  'routineRun',
  'research',
  'recordingTitle',
  'pitch',
  // One generate_video clip at its longest, beside a routine's Make videos.
  'videoClip',
  // A routine run with Make videos on: a run plus its longest clip.
  'videoRoutineRun'
] as const;
export type AiPriceFeature = (typeof AI_PRICE_FEATURES)[number];
export const aiPriceInputSchema = z.object({
  feature: z.enum(AI_PRICE_FEATURES),
  /** A suggestion's space: its own patterns make the prompt. */
  spaceSlug: z.string().max(100).optional()
});

/** The longest answer a client hands back from its runner. */
export const AI_RUNNER_ANSWER_MAX_CHARS = 100_000;

/**
 * How a server AI route is asked to run (`ai` on its input). Absent is
 * TRONS, for apps from before it. On a runner source the route answers
 * `{ runnerPrompt }` first; the client asks its runner and calls again with
 * `answer`, which the route checks and saves exactly as it would a Trons
 * answer, charging nothing.
 */
export const aiRouteInputSchema = z.discriminatedUnion('source', [
  z.object({ source: z.literal('TRONS') }),
  z.object({ source: z.literal('OPENROUTER') }),
  z.object({
    source: z.enum(RUNNER_AI_SOURCES),
    answer: z.string().max(AI_RUNNER_ANSWER_MAX_CHARS).optional()
  })
]);
export type AiRouteInput = z.infer<typeof aiRouteInputSchema>;

/** A route's first answer on a runner source: the prompt to run there.
 *  `autoTag`: Auto Tag's lists and the runner model's factiii, so the device
 *  checks the runner's answer itself and it never comes back to the server
 *  (What you post on Runner or the Vault, .specs/profile-audit.md). */
export type AiRunnerPrompt = {
  runnerPrompt: string;
  autoTag?: AutoTagChoices & { modelFactiiiId: number | null };
};

/** Who answered an OpenRouter call and what OpenRouter billed for it
 *  (.specs/ai-source.md): the model that actually ran (the completion's
 *  `model`, so `openrouter/auto`'s pick), its display name when OpenRouter's
 *  model list is to hand, and the call's cost in USD (`usage.cost`), null
 *  when OpenRouter did not say. Null on every other source. */
export type AiAnsweredBy = {
  model: string;
  name: string | null;
  costUsd: number | null;
};

/** What one AI call cost, on every route's answer. */
export type AiSpend = {
  chargedTrons: number;
  answeredBy: AiAnsweredBy | null;
};

// ── OpenRouter on Connected Apps ──

/** An OpenRouter key as OpenRouter issues them ("sk-or-v1-…"). */
export const openRouterKeySchema = z
  .string()
  .trim()
  .regex(/^sk-or-[A-Za-z0-9_-]{10,200}$/, 'That is not an OpenRouter key.');

/** An OpenRouter model id ("anthropic/claude-sonnet-4.5"); null is
 *  OpenRouter's own router. */
export const openRouterModelSchema = z
  .string()
  .trim()
  .max(120)
  .regex(
    /^[a-z0-9][a-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._:-]*$/,
    'Use an OpenRouter model id, like anthropic/claude-sonnet-4.5.'
  );

export const openRouterConnectSchema = z.object({
  key: openRouterKeySchema,
  model: openRouterModelSchema.nullable().optional()
});

export const openRouterSetModelSchema = z.object({
  model: openRouterModelSchema.nullable()
});
