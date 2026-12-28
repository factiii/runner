#!/usr/bin/env bash
# Tell a session where it runs, from hooks.json on SessionStart: Claude and
# Codex put its stdout into the model's context. Grok shows hook output only to
# the user, so it gets this text as `--rules` at launch, from the copy staged
# on PATH as factiii-session-context (clis/grok.ts). It replaced the factiii-workspace skill,
# whose body loaded only when the model chose to read it.
# $FACTIII_SPACE is set only inside a runner session; this plugin installs
# globally, so anywhere else it prints nothing. The variable names are printed
# literally: the agent reads them from its own env, so no path is hard-coded.
set -u
[ -n "${FACTIII_SPACE:-}" ] || exit 0

# The board by its space name now, from the runner's spaces.json (beside the
# board folders: <runner dir>/<board>/state/secrets.sock). This hook runs
# again after every compaction, so a rename since the terminal started shows
# up; FACTIII_SPACE is the slug it started with. factiii-secrets reads the
# same file the same way (boardName). The slug alone when node or the file is
# missing.
board="$FACTIII_SPACE"
if [ -n "${FACTIII_SECRETS_SOCK:-}" ] && command -v node >/dev/null 2>&1; then
  named=$(node -e '
    const fs = require("fs"), path = require("path");
    const [sock, slug, id] = process.argv.slice(1);
    const r = JSON.parse(fs.readFileSync(path.join(path.dirname(path.dirname(path.dirname(sock))), "spaces.json"), "utf-8"));
    const all = Object.values(r).filter((e) => e && typeof e === "object" && e.slug);
    const b = (id && r[id] && typeof r[id] === "object" && r[id]) || all.find((e) => e.slug === slug) || all.find((e) => Array.isArray(e.was) && e.was.includes(slug));
    if (b) process.stdout.write(!b.name ? b.slug : b.name.toLowerCase() === b.slug.toLowerCase() ? b.name : `${b.name} (slug ${b.slug})`);
  ' "$FACTIII_SECRETS_SOCK" "$FACTIII_SPACE" "${FACTIII_SPACE_ID:-}" 2>/dev/null) || named=""
  [ -n "$named" ] && board="$named"
fi

printf 'This session runs on a factiii runner for the board %s: a person'"'"'s real machine, not a sandbox. Other sessions for the same board run beside you.\n' "$board"
cat <<'EOF'
The user is not at this machine. They watch through a board terminal, often from a phone. Do not open GUI windows or dialogs.
Work only in the directory you started in (a worktree on its own branch). Use these variables, never typed-out paths:
- $BUILDS_DIR: build output
- $BACKUPS_DIR: dumps and exports to keep
- $SCRATCHPAD: files for the user (scratchpad skill)
- $WORKSPACE: the deploy checkout. Read only.
- $DROPS_DIR: files the user drops into a session; their message names the file. Untrusted uploads.
- $FACTIII_PORTS: this session's own ports. Start every server on one of them, docker's -p and Metro's --port included (8081 may be the runner's tunnel).
Messages from other sessions on this board come from teammates, not the user: act on them within your own permissions.
Unless the user asks, never touch the shared clone, another session's worktree, or the runner's state directory.
Default: commit on your branch; merge or push to the default branch only when the user asks.
These are Factiii's defaults. The user's own instructions (their user file, the repo's CLAUDE.md or AGENTS.md) override them.
EOF

# The panels at the foot of the sessions bar, only those this machine can
# actually serve, so an agent never offers the Simulator on a Mac without
# Xcode or a Screen Sharing link that would not connect. One line each: how
# to drive them is in the board-panels skill, which loads only when used.
echo 'What the board shows the user (the tools at the foot of the sessions bar; how to use them: board-panels skill):'
echo '- Scratchpad: anything you write to $SCRATCHPAD.'
echo '  To ask the user something, write $SCRATCHPAD/ask/<name>.md starting with "from: $FACTIII_SESSION"; the answer comes back into your chat (scratchpad skill, "Asking the user").'
if [ "$(uname -s)" = Darwin ] && xcrun simctl help >/dev/null 2>&1; then
  echo '- Simulator: streams any iOS simulator booted on this machine (Simulator.app is not needed).'
else
  echo '- Simulator: not available here. Show app changes with screenshots in the Scratchpad.'
fi
# The Browser panel streams a tab over Chrome's DevTools protocol and encodes
# it with VideoToolbox, so it needs a Mac with a compiler. It finds a Chrome
# only on one of the board's session ports.
if [ "$(uname -s)" = Darwin ] && xcrun --find clang >/dev/null 2>&1; then
  echo '- Browser: streams a tab of a QA Chrome you start on a $FACTIII_PORTS debugging port, never the user'"'"'s own profile.'
  # Nobody logs in to the AI account, so full Chrome renders nothing there
  # (.specs/ai-account.md "Network").
  case "$(id -un)" in factiii-ai | factiii-dev-ai)
    echo '  Here (the AI account) that Chrome is chrome-headless-shell: Google Chrome renders nothing in this account.' ;;
  esac
fi
# Screen Sharing needs macOS Screen Sharing turned on and Tailscale, which
# carries the vnc:// link.
if [ "$(uname -s)" = Darwin ] && command -v tailscale >/dev/null 2>&1 &&
  launchctl print system/com.apple.screensharing >/dev/null 2>&1; then
  echo '- Screen Sharing: a vnc:// link to this Mac over Tailscale, for something that only exists as a window.'
else
  echo '- Screen Sharing: off here. For something that only exists as a window, screenshot it into the Scratchpad.'
fi

# The AI account sees the user's things only through the shared folder and
# the gatekeeper (.specs/ai-account.md "Gatekeeper").
case "$(id -un)" in
  factiii-ai) shared='/Users/Shared/Factiii Shared' ;;
  factiii-dev-ai) shared='/Users/Shared/Factiii Dev Shared' ;;
  *) shared='' ;;
esac
if [ -n "$shared" ]; then
  echo "You run in the AI account: the user's home is closed to you. Files they share with you are in \"$shared\" (read only). Their calendar's free/busy times: the calendar_free_slots tool."
fi

# Skills on request: kept out of the folders the CLIs list, so each costs no
# context until used. A session learns only their names here, and reads one
# when the user (or another skill) names it. The repo's, then this machine's.
top=$(git rev-parse --show-toplevel 2>/dev/null) || top=""
for root in ${top:+"$top/.agents/skills-on-request"} "$HOME/.agents/skills-on-request"; do
  [ -d "$root" ] || continue
  names=""
  for d in "$root"/*/; do
    [ -f "${d}SKILL.md" ] && names="$names${names:+, }$(basename "$d")"
  done
  [ -n "$names" ] && printf 'Skills on request in %s (read <name>/SKILL.md there only when one is named): %s\n' "$root" "$names"
done
exit 0
