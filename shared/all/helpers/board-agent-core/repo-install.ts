import path from 'path';

import type { ExecTarget } from './exec';
import { detectRepoDefaults } from './repo-defaults';

// A session's new worktree has the repo's files and none of its
// dependencies, so the runner runs the repo's install command there by
// itself, once, as a step of the session's start
// (.specs/space-to-terminal.md "Adding a repo"). The command is the one the
// board's Settings show (`detectRepoDefaults`), read from the worktree's own
// files, so it is the branch's.

/** In the worktree's own git dir: gone with the worktree, never in a commit. */
const MARKER = 'factiii-install';

/** An install that waits on a question never ends by itself. */
const INSTALL_TIMEOUT_MS = 15 * 60_000;

/** The last thing the command said, for the one line that says why. */
const lastLine = (output: string): string =>
  output.trim().split('\n').pop()?.trim() ?? '';

/**
 * Run the repo's install command in `worktree`, unless it has none or this
 * worktree has had it. Output goes to `log` line by line. Never throws: the
 * session opens either way. Resolves '' when nothing ran or it worked, else
 * what failed, for the session to show.
 */
export async function installInWorktree(
  target: ExecTarget,
  worktree: string,
  log: (line: string, failed?: boolean) => void
): Promise<string> {
  let command = '';
  try {
    const files = (await target.run(['ls', '-A', worktree])).split('\n');
    const packageJson = files.includes('package.json')
      ? await target
          .run(['cat', path.join(worktree, 'package.json')])
          .catch(() => null)
      : null;
    command = detectRepoDefaults(files, packageJson).installCommand;
    if (!command) return '';

    const gitDir = (
      await target.run([
        'git',
        '-C',
        worktree,
        'rev-parse',
        '--absolute-git-dir'
      ])
    ).trim();
    const marker = path.join(gitDir, MARKER);
    const ran = await target.run(['test', '-e', marker]).then(
      () => true,
      () => false
    );
    if (ran) return '';
    // Before the run: a failed install is not tried again by itself either.
    await target.writeFile(marker, `${command}\n`);

    log(`Installing dependencies: ${command}`);
    let sent = 0;
    const result = await target.step(command, {
      cwd: worktree,
      timeoutMs: INSTALL_TIMEOUT_MS,
      // Whole lines only, each once: `combined` is everything so far.
      onOutput: (combined) => {
        const end = combined.lastIndexOf('\n');
        if (end < sent) return;
        for (const line of combined.slice(sent, end).split('\n')) {
          if (line.trim()) log(line);
        }
        sent = end + 1;
      }
    });
    if (result.ok) {
      log('Dependencies installed.');
      return '';
    }
    return fail(command, lastLine(result.stderr), log);
  } catch (err) {
    return fail(command, err instanceof Error ? err.message : String(err), log);
  }
}

function fail(
  command: string,
  why: string,
  log: (line: string, failed?: boolean) => void
): string {
  const message = [
    command
      ? `The install command failed: ${command}.`
      : "Could not read the repository's install command.",
    why,
    command && 'Run it in the terminal to see why.'
  ]
    .filter(Boolean)
    .join(' ');
  log(message, true);
  return message;
}
