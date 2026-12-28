// How a card's terminal tabs get their labels.
//
// tmux is asked for one line per pane and this file turns those lines into the
// strip's labels, so the format string and the parser that reads it stay
// together - reorder one and the other stops making sense.

/** Columns of the `list-panes` read. `pane_title` comes last because it is the
 *  only field that can contain the separator. `host` rides along because tmux
 *  seeds an untouched `pane_title` with it.
 *
 *  `@factiii-fp` and `pane_dead` ride along too: this sweep already runs on
 *  every tab-strip read, so staleness and dead panes cost no extra round trip
 *  to learn. `pane_pid` (the pane's shell) is matched against `PARENTS_MARK`'s
 *  list to tell a busy tab from an idle one. */
export const TAB_LIST_FORMAT =
  '#{session_name}|#{pane_current_command}|#{host}|#{@factiii-fp}|#{pane_dead}|#{pane_pid}|#{pane_title}';

/** Ends the `list-panes` dump when the read also asks `ps -A -o ppid=` for
 *  every process's parent: a pane whose shell is one has something running.
 *  One extra process per read, not one per tab. tmux names a pane by its
 *  terminal's foreground group, which is the shell's own when the shell ran
 *  its program with no job control (the agent tab's claude): only the child
 *  tells that tab is busy. */
export const PARENTS_MARK = '--factiii-parents--';

/** Foreground names that mean "nothing is running here". A shell never sets a
 *  title, so a title found on one is a leftover from the program that just
 *  exited - label the tab with the shell instead of a stale summary. Panes
 *  start on `bash`; the rest are what a user switches to by hand. */
export const SHELL_COMMANDS = new Set(['bash', 'sh', 'zsh', 'fish']);

/** What the strip shows: the tab's number, which tmux gave it in the order the
 *  tabs were made and which no other tab's closing shifts, then its name. */
export const tabLabel = (tab: { id: string; name: string }): string =>
  `${tab.id} ${tab.name}`;

/**
 * VSCode-style tab label. Programs publish what they are doing as the terminal
 * title (OSC 0/2), which tmux keeps as `pane_title` - claude writes its current
 * task there. Fall back to the process name when the pane has no title of its
 * own. The `.exe` strip is for claude, whose npm package ships its real binary
 * as `bin/claude.exe`, so tmux reports that name.
 */
const tabName = (
  cmd: string,
  host: string,
  title: string,
  busy: boolean | undefined
): string => {
  const command = cmd.replace(/\.exe$/, '') || 'bash';
  if (!title || title === host) return command;
  // A busy shell's title is its program's, not a leftover.
  return SHELL_COMMANDS.has(command) && !busy ? command : title;
};

type TerminalTabRow = {
  id: string;
  name: string;
  /** The digest this session was CREATED under, or '' for one that predates
   *  the stamp. Compared against the current digest by the caller, which is
   *  the only place that knows what current means. */
  fp: string;
  /** tmux keeps a pane whose process exited (`remain-on-exit`), so the tab
   *  survives a stray `exit`. Restarting it is what brings it back. */
  dead: boolean;
  /** Something runs in it: a program, or a child of its shell. Absent when
   *  the read did not ask `ps` (`PARENTS_MARK`). */
  busy?: boolean;
};

/**
 * Pull this card's tabs out of a `list-panes -a` dump. `prefix` is the card's
 * tmux session prefix; every other card's panes are in the same dump and are
 * skipped. Our sessions are single-pane, so the first line for an id wins.
 */
export const parseTerminalTabs = (
  stdout: string,
  prefix: string
): TerminalTabRow[] => {
  const byId = new Map<string, TerminalTabRow>();
  const [panes = '', ps] = stdout.split(PARENTS_MARK);
  // No `ps` there (a bare container) leaves busy unknown, not every tab idle.
  const parents = ps?.trim() ? new Set(ps.split(/\s+/)) : null;
  for (const raw of panes.split('\n')) {
    const line = raw.trim();
    if (!line.startsWith(prefix)) continue;
    const parts = line.slice(prefix.length).split('|');
    // The format emits six separators; fewer means a truncated line.
    if (parts.length < 7) continue;
    const id = parts[0]!.trim();
    if (!id || byId.has(id)) continue;
    const cmd = parts[1]!.trim();
    const busy = parents
      ? !SHELL_COMMANDS.has(cmd) || parents.has(parts[5]!.trim())
      : undefined;
    byId.set(id, {
      id,
      name: tabName(
        cmd,
        parts[2]!.trim(),
        parts.slice(6).join('|').trim(),
        busy
      ),
      fp: parts[3]!.trim(),
      dead: parts[4]!.trim() === '1',
      ...(busy === undefined ? {} : { busy })
    });
  }
  return Array.from(byId.values()).sort(
    (a, b) => (parseInt(a.id, 10) || 0) - (parseInt(b.id, 10) || 0)
  );
};

/**
 * The tabs on these posts that run an older setup than `current` (the
 * runner's terminal digest now): what the refresh prompt counts and a refresh
 * restarts. A tab opened since the update was stamped with `current`, so it
 * never counts; one with no stamp predates stamping and does.
 */
export const staleTerminalTabs = (
  stdout: string,
  postIds: string[],
  current: string
): { postId: string; tabId: string }[] => {
  if (!current) return [];
  return postIds.flatMap((postId) =>
    parseTerminalTabs(
      stdout,
      `terminal-${postId.replace(/[^a-zA-Z0-9._-]/g, '_')}-`
    )
      .filter((row) => row.fp !== current)
      .map((row) => ({ postId, tabId: row.id }))
  );
};

/**
 * Whether a client shows the refresh prompt. Any answer is recorded on the
 * runner against the digest (`bareAckTerminalDigest`), so `acked` is the same
 * for every browser, phone and desktop app: the prompt is answered once per
 * update that changes terminals, not once per device.
 */
export const askTerminalRefresh = (health: {
  acked: boolean;
  staleTabs: unknown[];
}): boolean => health.staleTabs.length > 0 && !health.acked;
