---
name: board-panels
description: Show the user an iOS app in the board's Simulator panel, a web page in its Browser panel, or a desktop window through Screen Sharing. TRIGGER before booting a simulator, starting Chrome or Playwright for QA, or telling the user to open one of the board's panels.
license: ISC
---

# board-panels

The tools at the foot of the board's sessions bar stream this machine to the
user. The session's start text says which ones this machine can serve. Files
for the Scratchpad panel are the scratchpad skill's.

## Simulator

Streams and controls any iOS simulator booted on this machine.

1. `xcrun simctl boot <udid>`, then install and launch the app.
2. Tell the user to open the Simulator panel and pick the device (press ↻ if
   it stays black).

Simulator.app is not needed and may not be installed: never conclude there is
no UI because it is missing. Every simulator belongs to the runner, not to the
session that booted it: look at, screenshot, tap and reuse a booted one rather
than boot another. Don't shut one down while another session's app runs on it.

## Browser

Streams and controls a tab of the Chrome you test web pages in.

1. Start Chrome or Chromium (headless is fine) with
   `--remote-debugging-port=<a port from $FACTIII_PORTS>` and
   `--user-data-dir="$BUILDS_DIR/qa-chrome-profile"`, the board's QA profile,
   so logins survive between runs. With Playwright, pass the port in `args` to
   `chromium.launchPersistentContext("$BUILDS_DIR/qa-chrome-profile", ...)`.
2. Tell the user to open the Browser panel and pick the tab.

Never point it at the user's own Chrome profile. The panel finds a Chrome only
on one of the board's session ports.

In the AI account (`whoami` is `factiii-ai` or `factiii-dev-ai`), Google
Chrome renders nothing, headless or not: nobody is logged in to that account.
Use Playwright's `chrome-headless-shell` (`npx playwright install
chromium-headless-shell`; Playwright's headless Chromium without a `channel`
already is it) with the same two flags.

## Driving the user's own Chrome (a laptop)

When the user wants an agent (Claude in Chrome) to drive Chrome on their own
computer, tell them to give it a profile of its own, never their everyday one:

1. Chrome > Profiles > Add, named "Factiii Agent". Sign in to test or seed
   accounts only, never their own mail, bank or password manager.
2. Install Claude in Chrome in that profile only, and in its settings allow
   only the sites the agent needs (the preview, the app under test).
3. Never start Chrome with `--remote-debugging-port` on any profile of theirs:
   every program and account on the computer can drive a Chrome that does.

## Screen Sharing

A `vnc://` link to this Mac over Tailscale, which the user opens in macOS
Screen Sharing or a VNC app. It is not streamed through the board: for
something that only exists as a window, tell the user to open it there. When
it is off, take a screenshot into `$SCRATCHPAD` instead.
