// The one-time notice before someone's first headless Codex or Grok run with
// no approval prompts on a runner (.specs/codex-permissions.md "The new-user
// notice"; Jon 2026-11-11, q43; Grok 2026-12-13). Board chat, releases and
// skill runs on Codex run with no sandbox and no approval prompts, and so do
// releases and skill runs on Grok, for members as well as the owner, and
// every person is told so once, per runner, before the first such run. The
// runner holds who has seen it and refuses the run until they have; the app
// asks, records the answer, and starts the run again.

/** The actions whose Codex or Grok run the runner holds for the notice
 *  (engine.ts `codexNoticeNeeded`): board chat (`ask`, Codex only), a
 *  release and a skill run, and a session's chat turn on a board set to Full
 *  access. The app starts only these again after the person continues. */
export const CODEX_NOTICE_ACTIONS: ReadonlySet<string> = new Set([
  'ask',
  'deployRunStart',
  'skillRunStart',
  'bareChatSend'
]);

export const CODEX_NOTICE_TITLE =
  'Codex and Grok run without approval prompts here';

/** Plain text: what Codex and Grok do on this runner, before the person's
 *  first such run. */
export const CODEX_NOTICE_MESSAGE =
  "Codex and Grok run without approval prompts on this runner. Releases and skill runs on either, board chat on Codex (with no sandbox), and a session's chat on a board set to Full access can run any command as this computer's user. Secrets still go through the runner's job gate. This shows once.";

export const CODEX_NOTICE_CONTINUE = 'Continue';

/** The runner's refusal of a Codex or Grok run for someone who has not seen
 *  the notice. One string the app matches (`isCodexNoticeRequired`), as
 *  `VAULT_OLLAMA_ONLY` is; an app too old to ask shows it as it is. Keeps
 *  its Codex-only words: apps on phones match this exact text. */
export const CODEX_NOTICE_REQUIRED =
  'Codex runs without a sandbox or approval prompts on this runner. Continue past that notice once in the Factiii app (update the app if it does not ask), then start again.';

/** What a Cancel on the notice leaves the run with. */
export const CODEX_NOTICE_CANCELLED =
  'Nothing started: on this runner Codex and Grok run without approval prompts only after you continue past that notice.';

/** Is this error the runner holding a run for the notice? */
export const isCodexNoticeRequired = (
  message: string | null | undefined
): boolean => message?.startsWith(CODEX_NOTICE_REQUIRED) ?? false;
