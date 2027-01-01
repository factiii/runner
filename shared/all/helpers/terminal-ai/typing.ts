// "The person is in the middle of typing in this tab": an inbox message
// (inbox-delivery.ts) pasted then would be sent together with their
// half-typed line. Read off the keys a board client sends a tab
// (terminal.ts stdin), never off the screen. What the runner types itself
// (chatTerminal.ts typeInPane, pasteIntoAgent) goes through tmux, not here,
// so it never counts.

/** A half-typed line nobody touched for this long no longer holds a
 *  message: it goes in as before. */
export const TYPING_LAPSE_MS = 2 * 60_000;

/** A paste from the person: text at their prompt, newlines included. */
const PASTE_START = '\u001b[200~';
/** What a terminal sends that is not typing: arrows, focus and mouse
 *  reports, answers to the CLI's queries (CSI, OSC, DCS), Alt and
 *  Shift+Enter chords (ESC and one character). */
const ESCAPES =
  /\u001b(?:\[[0-?]*[ -/]*[@-~]|[\]P][^\u0007\u001b]*(?:\u0007|\u001b\\)|[^[\]P])/g;
/** Enter, Ctrl-C and Ctrl-U: the line was sent or cleared. */
const LINE_ENDS = new Set(['\r', '\u0003', '\u0015']);
const DELETE = '\u007f';

/** tmux session (one per tab) -> when its person last typed into a line
 *  they have not sent or cleared. */
const typedAt = new Map<string, number>();

/** Keys from a board client to the tab `tmuxSession`. */
export function noteTerminalInput(
  tmuxSession: string,
  data: string,
  now = Date.now()
): void {
  let typed = data.includes(PASTE_START) ? true : undefined;
  if (typed === undefined) {
    for (const key of data.replace(ESCAPES, '')) {
      if (LINE_ENDS.has(key)) typed = false;
      else if (key >= ' ' && key !== DELETE) typed = true;
    }
  }
  if (typed) typedAt.set(tmuxSession, now);
  else if (typed === false) typedAt.delete(tmuxSession);
}

/** Someone has typed in that tab since their last Enter, and not long ago. */
export function personTyping(tmuxSession: string, now = Date.now()): boolean {
  const at = typedAt.get(tmuxSession);
  if (at === undefined) return false;
  if (now - at < TYPING_LAPSE_MS) return true;
  typedAt.delete(tmuxSession);
  return false;
}

/** Nobody is mid-line in any tab: no pane needs looking up. */
export const nobodyTyping = (): boolean => typedAt.size === 0;
