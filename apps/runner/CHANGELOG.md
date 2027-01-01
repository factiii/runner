# Changelog

All notable changes to `@factiii/runner` are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [1.11.1] - 2027-01-01

### Changed
- **The README (the npm page) is rewritten for the runner as it is today**: install from GitHub Releases or npm, the parts, every command, updates, platforms, security and uninstall. It still said npm blocked every release and linked 0.39.0.
- `DISCLOSURE`: how often the runner looks for an update (after it starts, when a release is announced, once a day), and that an approved one-off command can use deploy secrets, not only a named job. No code changed.

## [1.11.0] - 2027-01-01

### Added
- **A removed share ends on the runner without your app** (.specs/runner-vault.md "Sharing"). New socket event `runner:factiii-shares` (`shares`, `boardGone`): the server sends the runner the factiii shares it keeps for you when you remove one, when a board you shared with is deleted, and each time the runner connects, so a share removed while the runner was offline is dropped when it comes back, not when your app next reaches it. The runner only takes away with it (`vaultFactiiiShares` with the new `prune` field: what Runner keeps and the list lacks is deleted, nothing is added), so the server cannot open a file to anyone; a new share still comes only from your own app over the direct link. `boardGone` drops a deleted board from the links its members hold. Client coupling: none; an older runner ignores the event, and an older server never sends it (the app's send on connect stays).
- **Posts in a runner's stores take replies, votes and reposts** (.specs/posts.md "Posts on a runner"). `vaultPost` (a store action, never on the relay) reads a file's post and its thread (`thread`), replies under a post (`reply`), votes as Factiii counts a vote (`vote`), reposts a file inside its store and lists the newest reposts (`repost`, `reposts`), and lets whoever wrote a reply or a repost change it (`edit`) and they or the store's owner delete it (`delete`). Whoever may read a post may vote, reply and repost on it; the Vault stays its owner's alone. `vaultFiles` gives each file its post's counts. Move to… between the two stores carries a file's replies, votes and reposts. Two tables in the store: `Vote`, and reposts in `Post.repostId`.
- **Factiiis made on the runner itself** (.specs/factiiis.md "Factiiis on a runner"). `vaultFactiii` (a store action, never on the relay) lists the factiiis made in a store, and for the owner alone makes, renames, deletes, tags a file's post with one, and records a publish to Factiii (`published`: its tags move to the id Factiii gave, and `RunnerFactiiiSync` keeps which and when). Their ids are below zero, where no id of Factiii's is, and the store refuses any other; a reader is told only the ones on files they read. `vaultFiles` takes `factiiiId` of either kind. A new table in the store, `Factiii`, with no foreign key in or out.
- **Text and stickers in Make a video** (.specs/screen-recording.md "Make a video"). `recordingCompose` may carry `marks`: words in the caption font (a size, a colour, an outline, a dark box behind, an alignment) or a built-in shape (arrows, a ring, a box, a check, a cross), each at a place given as parts of the frame for a span of the new video, with fades up to 1 s. They are written into the captions' ASS file and drawn over the overlays and under the captions, so they need an ffmpeg with libass as captions do. At most 12. Announced as feature `recordingComposeMarks`; an app refuses to send them to a runner without it, and an older app's request is unaffected.
- **Overlays in Make a video** (.specs/screen-recording.md "Make a video"). `recordingCompose` may carry `overlays`: videos and images (`image`) drawn over the clips and under the captions for a span of the new video, each in a box given as parts of the frame (`x`, `y`, `w`), as a rectangle, with rounded corners or as a circle, with an opacity, a thin white border and fades up to 1 s; a video overlay's own sound is mixed in as the audio row's is. At most 6. Announced as feature `recordingComposeOverlays`; an app refuses to send overlays to a runner without it, and an older app's request is unaffected. Sounds on the audio row may now overlap: the clips' sound is turned down once while any plays, and the mix ends in a limiter.
- **Transitions between clips, and an audio row, in Make a video** (.specs/screen-recording.md "Make a video"). A `recordingCompose` clip may carry `transition` (`type`: fade, fadeblack, fadewhite, slideleft, slideright, wipeleft, wiperight or zoom; `durationSec` 0.2 to 2): it is blended into the next clip with ffmpeg's `xfade`, the sound cross-faded over the same span, never longer than half of either clip, and the video is shorter by it. `recordingCompose` may carry `audio`, up to 10 sounds mixed under the clips (each `from` a store file or a Factiii URL, a video's sound or a sound file; `startSec` in the new video, `trim`, `muted`, `volume` 0 to 2, `fadeInSec` and `fadeOutSec` up to 3), and `duck`, the clips' own loudness (0 to 1) while one plays; levels are as set (`amix` with `normalize=0`) and what runs past the video's end is cut. Announced as `recordingComposeTransitions` and `recordingComposeAudio`. Client contract: an app must not send either to a runner that does not announce it, since an older runner would drop them without a word.
- **Timed lines for the videos the runner hears** (.specs/runner-vault.md "Speech"). The Vault transcripts part keeps each heard piece's start and end with the file's words (a new table in the store, `RunnerHeardCue`), and `vaultTranscript` may carry `cues`, the adding device's timed pieces. New action `vaultTranscriptCues` (`uploadId`, `store`; a store action, never on the relay; read by whoever may download the file) answers `{ state, cues }`: `ready` with the lines, `hearing` while the runner hears the file (a file heard before this release is heard once more in the background when its timings are first asked for), `none` without the part. The video editor draws a runner video's captions from them, whatever its size. Announced as `vaultTranscriptCues`.
- **Captions in Make a video are drawn as sent, in one font** (.specs/screen-recording.md "Make a video"). `recordingCompose` may carry `captionLines`: each clip's `captions` are then caption lines already (a person may have edited them) and are drawn as sent, where a line's middle is inside the clip's trim, never cut into words again. The captions file is now ASS in the video's own pixels with the line breaks made by the plan, drawn in DejaVu Sans Bold, which the package ships (`fonts/`, its licence beside it) and hands to libass, so a runner's video and Factiii's have the same letters as the editor's preview. A caption's outline is an eighth of its letters (thinner on a narrow frame). No new feature name: a runner from before reads the lines as words and cuts them again.
- **Unattended secrets: jobs the owner allowed run with no unlock** (.specs/runner-secrets-unattended.md). A board can have a second store, the unattended tier, with its own age key in a 0600 file beside it, so an allowed job runs at 3 am or after a reboot with no password and no push; the agent still gets only the job's redacted output. Nothing exists until the runner's owner turns it on with the board password (`unattendedSet`). The owner moves a secret into the tier or back (`secretTierSet`, the password both ways); a name used by a `dangerous` job or a job with a `target`, a server env value, `GH_TOKEN` / `GITHUB_TOKEN` and an env file are refused. A job asks with `"unattended": true` in jobs.json (refused there with `dangerous` or a `target`) and runs unattended only once the owner allowed it with the password (`unattendedJobAllow`, pinned to a hash of its definition: a changed command, key, file, param or timeout ends the allow), while every key and file it names is in the tier, the tier is on, and under 60 runs an hour; anything else is gated exactly as before. An unattended run's env holds tier values only and the gated store is not opened for it. `unattendedJobRevoke`, turning the tier off and Lock now (which pauses it until the next password answer) take no password. `unattendedState` is the owner's view: names, switches and why each job is gated. All five actions are the owner's alone; the three that give something never ride the relay. A password change re-keys the tier's key too. New audit actions: `tier-set`, `unattended-allow`, `unattended-revoke`, `unattended-on`, `unattended-off`, `unattended-run`, `unattended-refused`; a `job-end` of such a run carries `unattended: true`. **With the ops user off, a process of the runner user (a session) can read the tier's files**, which is why only read-scoped credentials may be in it. With the ops user on, the ops half holds the tier and answers the same five actions (ops socket ops `tier-state`, `tier-switch`, `tier-move`, `tier-allow`, `tier-revoke`), so no session can read it. Announced as `unattendedTier`. `unattendedState` also lists the board's gated secrets, each with why it may not move into the tier, so the app says so before a move is asked for. `factiii-runner doctor` has one more optional line, "Unattended secrets on an encrypted disk": unmet on a Mac whose FileVault is off while a board's tier is on. Client coupling: the web's Board Settings > Secrets shows the tier to the owner on a runner that announces `unattendedTier` and says "Update this runner" on one that does not; the jobs list's new `unattended` flag is ignored by older apps.
- **A shape for the new video in Make a video** (.specs/screen-recording.md "Make a video"). `recordingCompose` may carry `shape`, a ratio of two whole numbers from 1 to 99 between 1:4 and 4:1 (16:9, 9:16, 1:1, or any other): the video is 1920 on its longer side and at most 1080 on its shorter, every clip fitted into it over a blurred copy of itself, or zoomed and cropped with `verticalMode` `fill`; captions are sized to the frame. `vertical` alone, from an app from before shapes, makes what it always did. Announced as `recordingComposeShape`.
- **Fill for a vertical video in Make a video** (.specs/screen-recording.md "Make a video"). `recordingCompose` may carry `verticalMode` (`fit`, the default: the whole clip over a blurred copy; `fill`: zoomed to cover 1080×1920 and cropped) and each clip a `crop` (0 to 1, the middle when absent: where its kept part sits along the cropped axis). Announced as `recordingComposeFill`. Client coupling: the web's video editor refuses Fill on a runner that does not announce it ("This runner cannot fill the tall frame yet"), so the web can ship first.
- **A clip's sound in Make a video** (.specs/screen-recording.md "Make a video"). A `recordingCompose` clip may carry `muted` (silence in its place) and `volume` (0 to 2, 1 when absent; ffmpeg's `volume` filter). Announced as `recordingComposeSound`. Client coupling: the web's video editor refuses Mute and Volume on a runner that does not announce it ("This runner cannot change a clip's sound yet"), so the web can ship first; a split (the same file as two clips) needs nothing new.
- **Board members read what you share in Runner** (.specs/runner-vault.md "Sharing"). A member of a board this runner is on can list, search and download your files in Runner that you made public (`vaultPublicSet`; public means everyone let onto this runner, never the internet) or that carry a factiii you shared with them or their board (`vaultFactiiiShares`, the list your app sends over the direct link; table `FactiiiShare`, migration `0019`). It gives no level: no jobs, terminals, events or screen, and never the Vault. Nothing changes until you share something: only then does the runner name its boards to Factiii (`runner:access-state` `boards`). Leaving the board ends it on open links.
- **The runner tells you when a CLI needs signing in to again** (.specs/runner-window.md "Sign in again"). `attention` now carries `cliSignins`: per CLI (Claude Code, Codex, Grok), `again` when its sign-in ended since the runner started (it was signed in and no longer is, or a headless run failed with the account's refusal such as "Please run /login" or a 401) and `expiresAt` when the CLI says when it ends (Claude Code only). Read from the CLI's own status command, never a model call; state and a date only, no token. A signed-in answer is now asked again after 5 minutes instead of kept until a restart, so a board's `claudeLoggedIn` / `codexLoggedIn` / `grokLoggedIn` follow a sign-in that ended. Client coupling: the web and phone runner badge show "Sign in to Claude Code again" and "Claude Code sign-in ends in 2 days" only from a runner that sends `cliSignins`; an older runner or app shows what it did before.
- **Vault transcripts: the runner hears your videos and audio itself** (.specs/runner-vault.md "Speech"). A new part, `vault-transcripts` (in the Runner and Vault for Oakbox module; doctor check `vault-transcriber`), installs Python 3.12 with uv, faster-whisper and the whisper `base` model (about 400 MB) into `parts/vault/transcriber`; nothing is downloaded until it is added. With it, every video and audio file in Runner and the Vault is heard once on this machine, whatever route it came by and however long (the first six hours of a file), and its words are stored as a device's are; a device's ten-minute transcript is replaced by the whole file's. Free, on the CPU, no network while hearing; a Vault file is in the clear in a private temp folder only while it is heard. A Mac with Apple silicon, or Linux. Not heard: a synced OneDrive file. Client coupling: none; an app from before it shows the part with a generic icon.
- **Videos and audio added to Runner or the Vault are found by what was said** (.specs/runner-vault.md "Speech"). `vaultTranscript` (`uploadId`, `transcript`, `store`; a store action, never on the relay) takes the words the adding device heard and writes them as the file's rows after its path, embedded like a document's; only for the caller's own file, and only once. A file with such rows is now marked `SPEECH` when it is read (it was left unmarked, so Categorize skipped it and its page said it was not read), a screen recording's included. Announced as `vaultTranscript`. Client coupling: the web's add (Oakbox and New Post's Bulk upload) hears the file in the browser and sends its words only to a runner that announces it, so the web can ship first.

### Fixed
- **A repost of a file that is no longer shared with you shows nothing of the file.** Whoever reposted a file in Runner still opened their repost after the share was removed, and its thread came with the file's name, tags and type (the download was already refused). `vaultPost` `thread` now answers `file: null` for it, and the app draws the repost with no quote.
- **One video the transcriber cannot finish no longer blocks the hearing queue** (.specs/runner-vault.md "Speech"). A file that timed out was tried again first on every run, so nothing after it was ever heard. A failure is now counted on the file (a new table in the store, `RunnerHearingFailure`): it waits behind the files not tried yet, and after three failures it is skipped. Asking for its captions more than an hour after its last failure tries it again.
- **A link to a file's post still opens after Move to…** (.specs/posts.md "Posts on a runner"). The copy in the other store got a new post id, so the old link found nothing. The post now keeps its id through a move, as its replies and reposts did; the app looks in the runner's other store when the post is not in the one the link names.
- **Times in a runner's stores are UTC.** The Vault's database started in the machine's time zone, so every time it stamped itself (when a file was categorized, a note or folder was made or updated) was local time that the apps then read as UTC: hours off anywhere but UTC. Its session is now UTC from the moment it opens. Rows written before keep their old times. Also: a heard file's page no longer runs its name into its first words.
- **Vault search installs on a Mac again.** The Mac build left torch unpinned, so uv fetched torch 2.16, which has no `torch.jit.trace`, and `convert_text.py` failed (`AttributeError: module 'torch.jit' has no attribute 'trace'`). torch 2.14.1 and torchvision 0.29.1 are now pinned on a Mac as they are on Linux. The next step then failed the same way on a new open_clip (4.3: `Unsupported fx node alias` in `convert_clip.py`), so `open_clip_torch` is pinned to 3.3.0 on both. And the built models then failed to load on tokenizers 1.0 (`'tokenizers.Tokenizer' object has no attribute 'enable_truncation'`), so what it serves with keeps tokenizers under 1. Client coupling: none; Oakbox's Backend card now also says why a part's last install failed.
- **A message from another session no longer sends your half-typed line with it** (.specs/session-tools.md "The inbox"). `message_session` pasted into the CLI's prompt and pressed Enter while you were typing there, so your text went in as one prompt with the message. The message now waits (hold `typing`: "someone is typing in its terminal") while you have typed in that tab since your last Enter, Ctrl-C or Ctrl-U, and goes in once you send or clear the line, or leave it alone for 2 minutes. Read off the keys the board sends the tab, never the screen. Client coupling: none; an older server or app drops the unknown hold word and says the message waits.

## [1.10.0] - 2026-12-29

### Added
- **Scratchpad search** (.specs/scratchpad.md "Search"). `scratchpadSearch` (`query`) answers the names of the text items (`.md`, `.html` with its tags stripped, `.txt`, `.json`, `.csv`, `.log`, `.url`) whose first 200 KB hold the query, case ignored; images, video and symlinks are never read. Announced as `scratchpadSearch`. Client coupling: the web and phone panels' search box (shown past 5 items) asks for it only from a runner that announces it, and match names only against an older runner, so the web can ship first.

### Fixed
- **A session switched to Chat before its first message no longer fails with "No conversation found"** (.specs/card-sessions.md "Session chat"). The terminal's Claude had a session id with no transcript yet; the chat's `--resume` of it failed with the reason in the result's `errors`, which the stream parser dropped ("Claude encountered an error"), so the start-a-new-conversation retry never ran and the terminal reopened on the empty id. The reason is now the turn's error text, and the chat starts a new conversation with the same message.

## [1.9.0] - 2026-12-28

### Added
- **The AI account, behind `ai-account.json` (off)** (.specs/ai-account.md, plan stage 1). `ai-account setup-script` (`--app`) prints the admin script that makes the hidden macOS user (own group, never `staff`, home 0700) and its LaunchDaemon; `ai-account serve` (run by that daemon as the account) serves `desktop.sock` and keeps the runner running there; `ai-account call` is Factiii Desktop's end of the socket; `ai-account on`, `ai-account off` and `ai-account status` (`--json`) read and set the setting. A runner started as the person refuses once the setting is on.
- **The store service, for the AI account** (.specs/ai-account.md "Store service", plan stage 2). With the AI account on, both runner stores (Runner and Vault) stay in the protected account (ops when on, else yours): `store serve` (its LaunchDaemon, `--owner-uid <v>` as the ops user, `--with-ops` as you, which also serves the ops socket when your runner dir has an ops config) serves them on `store.sock` in the ops run dir, and the runner in the AI account reaches them only through it, with no fallback. `store grants` (`--board <v>`, `--folder <v>`, `--json`) sets, from your account, which Runner folders a board's agents may read with the board MCP's new `store_search` and `store_read` tools (Runner only, never the Vault); each call writes a line in Runner's audit log. `ai-account setup-script` installs the store service too.
- **The gatekeeper, for the AI account** (.specs/ai-account.md "Gatekeeper", plan stage 4). `gatekeeper serve` (a LaunchAgent in your account) answers fixed questions for the AI account on `gatekeeper.sock`: v1 is Apple Calendar free/busy, times only, behind the board MCP's new `calendar_free_slots` tool. `gatekeeper calendar-allow` asks macOS for Calendar access once, `gatekeeper status` shows it, `gatekeeper call <arg> [arg]` calls the socket, and `gatekeeper audit` (`--limit <v>`) reads the audit log of every call, refusals included. `ai-account setup-script` also makes the shared folder the AI account can read.
- **Move a runner to the AI account** (.specs/ai-account.md "Migration", plan stage 5). `ai-account migrate --plan` shows what moves (it refuses while sessions run), `--script` prints the admin script that copies the runner dir into the AI account (stores stay protected, the at-rest key moves to the AI account's keychain, so no re-pair), and `--remove-old` prints the one that deletes the old copies once the move is good. `--from <v>` and `--to <v>` rehearse it on another folder. `ai-account off` stops the AI account's runner first, so the old one can take over.
- **The store channel** (.specs/ai-account.md "Store channel", plan stage 7). `storeSealed` (a store action, never on the relay) carries a store call sealed between the app and the store service (X25519, HKDF-SHA256, ChaCha20-Poly1305), with a ticket from Factiii naming who is asking; the runner in the AI account only relays it, and the service runs it with the ticket's scope. The service's keys (`store-channel.json`) go to Factiii Desktop over `store.sock` (`store channel-key`, your uid only) for it to publish. A runner keeping its stores itself refuses `storeSealed`. Announced as `storeChannel`.
- **`service install --replace`** stops a runner that was started by hand (every one of its processes) and loads the login service in its place, so Set up's "Keep it running after a restart" and "Switch the runner to the ops user" no longer leave the service written but unloaded.
- **Turn Tailscale on or off from the Server tab** (.specs/runner-keep-awake.md "On/off buttons"). `readinessSet` (owner only) runs `tailscale up` or `tailscale down` for the Server tab's "Stays up by itself" row and drops the cached readiness so the next read shows the change. Announced as `readinessToggle`.

### Changed
- **`ai-account off` starts this runner's login service again** after a rollback: the move had taken it down, so the runner stayed offline until the next login.
- **The runner's at-rest key is written to the Keychain through `security -i` on stdin**, no longer in `security`'s arguments, where every local user could read it in `ps` while it ran.
- **frpc carries frp's own TLS inside the WebSocket** (docs/server/frp-auth.md "Inner TLS"). `factiii-expose` connects to `frp.factiii.org:80` with `transport.protocol = "websocket"` and `transport.tls.enable`, trusting only frps's pinned certificate (`FRPS_CERT_PEM`, written to `<root>/.factiii-frps.crt`), so Cloudflare carries only ciphertext; it was `wss` on 443, whose one TLS layer Cloudflare ends. An env file from an older runner keeps `wss`.

## [1.8.0] - 2026-12-14

### Added
- **YouTube transcripts on the owner's runner** (.specs/scrapers.md "YouTube on the runner"). `runner:youtube-transcript` (`userId`, `videoId`) fetches one video's English transcript with this machine's own yt-dlp (no proxy, nothing paid) and keeps it in `~/.factiii-runner/youtube-transcripts/<videoId>.txt` (0600), answering `{ path }`; the text never goes back to Factiii. A video already kept is not fetched again. Without yt-dlp it refuses in words and the server fetches the transcript its own (paid, public) way. Only for the runner's owner. Announced as `youtubeTranscript`.
- **Scratchpad questions** (.specs/scratchpad.md "Questions"). An item under `ask/` whose first line is `from: <FACTIII_SESSION>` is a question from that session: each `scratchpadReview` on it also puts `<user> answered ask/<name>: approved|not approved. "<answer>"` in that session's inbox, delivered like message_session. A session that is gone is skipped; the answer stays in `.reviews.json`. The scratchpad skill gains "Asking the user" and the session-start context one line pointing at it.
- **Scratchpad reviews** (.specs/scratchpad.md "Reviews"). `scratchpadReview` (`name`, optional `approved` and `comment`) saves an Approved tick and a comment for one item in `$SCRATCHPAD/.reviews.json`, keyed by the item's name with `at` and `by` (the acting user's name), for the agents to read. `scratchpadList` items carry `review` when there is one. Deleting an item, its folder or clearing the scratchpad drops its entry. Same access as `scratchpadDelete`. Announced as `scratchpadReviews`.
- **`vaultFiles` rows carry `sha256`** (.specs/oakbox-stores.md "Copies in two places"): the bytes' hash, so the apps can find a file kept both in Factiii and on this runner, comparing on the device. Optional: a row with no stored hash leaves it out, and an older runner sends none.
- **`runner:member-removed`: leaving a board ends runner access there** (.specs/runner-member-access.md "Removing a member"). When someone leaves a board, is removed from it, or the space is deleted, the server names the user and the board, and the runner sets their level to None there as an owner's change would: their links close, the sessions they started stop, and the board's audit log gets one `shared-change` line ending "(board membership ended)". A runner that was offline is told when it reports its levels on connect. The server can only take a level away this way. A member who joins again is at None until the owner gives a level.
- **Local AI: Unload, context windows and speed** (.specs/runner-setup.md "Local AI that fits the machine"). The local-ai part offers `unload` while Ollama runs (`partsAct`, and `factiii-runner parts unload local-ai`): each loaded model is stopped (`keep_alive: 0`), the server left up. Every Ollama call sends the model's `num_ctx` (8K to 32K by size), so long chats keep their start. The runner's own `ollama serve` starts with flash attention, an 8-bit context cache and one model loaded at a time, unless the environment says otherwise. Activity's Ollama row carries each model's last speed (`tokensPerSecond`, optional).

- **The audit log's head goes to the server** (.specs/runner-secrets-gate.md "Audit log"). `runner:job-end` carries `audit: { count, hash }`: the line count of that board's `audit.jsonl` and the sha256 of its last line. `auditRead` takes `checkLine` and answers `lineHash` (that line's hash, null when the file is shorter) and `clearedAt`, so Audit can say whether the log still holds the line the server last saw. Every field is optional. Announced as `auditHead`.

### Removed
- **The card AI run** (the headless research, implement, review pipeline on a card, and merging its finished diffs). Nothing in the apps has started one since the card's AI icon began opening a terminal session. `cardExecute` with any `mode` but `bare` is refused in words, and `cardStartPreview`, `cardMergeSessions`, `cardAnswerQuestion`, `cardFeedback` and `cardHandoff` answer "Unknown board-agent action": the names stay in the surface until the next major. A card record an earlier runner wrote for such a run is left on disk with its worktree; it is no longer restored as a session. `cardMergeContent`, `cardFinalize` and `cardKill` are unchanged.
- **`vaultRpc`** (the shared vault router on the runner, with Prisma on PGlite). No app ever sent it: the apps call `vaultFiles`, `vaultSearch`, `vaultDownload` and `vaultDelete`, which are no longer marked deprecated. The runner answers `vaultRpc` with an error; the name stays in the surface until the next major. Adding the Vault part no longer installs `@prisma/client` (about 70 MB) into the engine folder, the runner no longer installs it in the background, and `dist/vault-client.js` is no longer shipped. An engine folder that already has it keeps it until the part is removed and added again.

### Fixed
- **Board tools survive a runner restart.** `factiii-board-mcp` no longer exits when the runner goes away mid-session (a self-update, say), which left the agent with no board tools until it restarted. It answers the calls that were open with an error and connects again on the next one, replaying the agent's `initialize`. With no runner at start it still exits.

### Changed
- **One access level for Claude, Codex and Grok** (.specs/codex-permissions.md). The board's `codexAccess` (still its name on the wire and on disk) now decides all three: Standard runs Claude and Grok in `auto`, Full in `bypassPermissions`, in a tab, a chat's tab and a session's chat turns. A board already on Full is on Full for Claude and Grok too.
- **The same member-session limits for every CLI** (.specs/session-tools.md "Launch flags"). A member's Codex starts with `features.agent_message_board=false`, in a tab and in chat turns, as a member's Claude refuses SendMessage; Grok's model has no tool that reaches another session.
- **Grok's runs with no approval prompts wait for the one-time notice** (releases, skill runs, and a session's chat on Full access), recorded per person as `<userId>:grok` in `codex-notice.json`; `codexNoticeAcknowledge` records both. The refusal keeps its old words for older apps.
- **`/model` in a session's chat for Codex and Grok** (`bareChatCommand`): the chat's next turns run on it (Codex through `-c model="…"`), and a Grok open in the terminal gets `/model <name>` typed in.
- **The ops user and the dev VM are not both on.** A runner with `ops.json` and `devvm.json` both enabled exits at start with one sentence naming them; `ops on` refuses while the dev VM is on and `devvm on` while the ops user is.
- **Sessions may merge to the default branch when the user asks.** The session note said "never push to the default branch or merge your own branch", which blocked merges Jon wanted. It now says to merge or push there only when the user asks.

## [1.7.0] - 2026-12-11

### Added
- **More than one repository on a board** (.specs/multi-repo-boards.md). `repoAdd` adds a repo beside the main one (or changes its branch), cloned into `repos/<id>`; `repoRemove` (with `confirm`) removes it, refused while a session works in it and answering branches GitHub does not have first. Both owner only. getConfig carries `repos`; `repo` on `cardExecute`, `cardRemoteBranches`, `repoDefaults` and start_session picks one, and sessions report theirs. The main repo stays the default, and deploy, Skills and Chat stay on it. Announced as `multiRepo`. A dev VM needs `factiii-runner dev-vm mounts` and a restart before a Code session in an extra repo works there.
- **`runner:skills`: an AI app the owner connected to Factiii reads this machine's skills** (.specs/skills.md "Any AI app"). The server asks with `op: list` or `op: read` and the owner's id; the runner answers from `~/.agents/skills` and refuses anyone but its owner.

### Fixed
- **A Routine's session closes when its run is done.** Its answer is kept on the run, so daily runs no longer leave one idle Chat session each on the board. A failed run's session stays open.

## [1.6.0] - 2026-12-06

### Added

- **Scratchpad folders.** The scratchpad lists files in folders too, up to four levels deep (an item's `name` is its path, `qa/shot.png`), and `scratchpadDeleteFolder` (with `folder`) deletes one folder and what is in it, never the root and never through a symlink. Clearing the scratchpad clears every level. Announced as `scratchpadFolders`.
- **Make a video from recordings.** `recordingCompose` joins a list of the owner's recordings, in order, into a new one on the runner: optionally vertical 9:16 over a blurred fill, with burned-in captions from the words the device heard. The originals are not changed. Announced as `recordingCompose`.

## [1.5.0] - 2026-12-06

### Added

- **Grok Build, beside Claude Code and Codex.** Grok runs in terminals, card AI, deploy and skill runs, the board's session chat, Ask and the runner's AI features, and in the dev VM; the runner installs the factiii plugin into it. It signs in with a device link and no code: `deviceLoginStart` and `deviceLoginCancel` (with `cli`), the `device-auth` event that carries the link, and `cliLogout` to sign it out. The same three serve Codex; its `codex*` actions stay for older apps. The board config carries `grokLoggedIn`.

### Changed

- **OneDrive: the runner keeps no sign-in.** OneDrive is connected once, on the owner's Factiii account, and the runner is lent a read-only (`Files.Read`) access token for an hour at a time (`onedriveEmbed.runnerToken`, with the runner's own token). No refresh token is stored on the runner, and the sign-in an older version sealed in `parts/runner-storage/onedrive.sealed` is deleted at start. `connectStart` and `connectPoll` answer that the app needs updating. Files are still read straight from Microsoft, and no file or its text reaches Factiii.

## [1.4.0] - 2026-12-02

### Added

- **Sync all of OneDrive** (`vaultOneDrive` `sync` with folderId `root`): the whole drive syncs as one folder, "All of OneDrive", stored under the drive's real id, so folders already synced are taken over without reading them again and a folder inside it is refused. The status carries `syncAll: true`, so the apps offer it only on a runner that can do it.

## [1.3.0] - 2026-12-02

### Added

- **OneDrive sync progress for the apps' sync banner** (`vaultOneDrive` status): each synced folder's `pending` (waiting to be read) and `failed` counts, the running sync's `stage` (`checking` the change feed or `listing`), and `lastRun` (the last sync that changed anything: added, changed and removed counts, kept in memory). All optional, so older apps ignore them.

### Fixed

- **Nested OneDrive folders no longer duplicate files** (.specs/oakbox-stores.md "Nested folders"). A file belongs to the outermost synced folder: syncing a folder takes over the synced folders inside it, re-pointing their files without reading them again, and syncing a folder inside one already synced is refused. A moved file gets its new path at once.

### Changed

- The npm description, homepage and keywords say what the runner does.

## [1.2.0] - 2026-11-30

### Added

- **Tag a person's private posts on their own runner** (the `serverAiPrompt` feature and the `runner:ai-prompt` socket event; .specs auto-tag). The server asks the owner's runner for the auto-tag answer before falling back to Trons, only for owners who turned on "Auto-tag my private posts".
- **gemma3:27b in the Private AI model table**, offered on 32 GB machines: it passed the folder Chat test 10/10 in three runs.
- **Move a runner to a new one from the app, with no file to carry** (the `runnerMigrate` feature; .specs/runner-lifecycle.md "Moving to a new machine"). `runnerMigrateExport` answers the boards and, given their passwords, the same migration `factiii-runner migrate export` writes, its secrets sealed under a one-time passphrase the runner makes and sends beside it; `runnerMigrateImport` puts it into the new runner, each board under the same password. The migration now also carries what it takes to start each server again (compose files, a pm2 process's script and arguments, a login agent's plist), and `runnerMigrateServers` answers the checklist from the last import and, with `recreate`, starts one server: the owner's confirm, one at a time. Owner only, never on the relay. A file import keeps the checklist too.

### Changed

- **MIT license** (Factiii LLC), shipped in the package (`LICENSE`) and at the public source mirror's root. 1.1.0 and earlier were published as ISC.

## [1.1.0] - 2026-11-28

### Added

- **A long screen recording is cut or moved where its file already is, never through the device** (the `recordingCopy` feature; .specs/screen-recording-places.md "Long recordings"). The new `recordingCopy` action reads a take from one of the runner's stores or from a signed Cloud URL, cuts it with the runner's ffmpeg when asked (the server's own trim plan), and writes it into a store as a new file, with its words and, in Runner Cloud, a poster frame, or sends it to Cloud in presigned multipart parts. It answers at once with a job id; `recordingCopyStatus` reports its progress, which Activity shows too (`progress` on a job). The old file stays unless `deleteSource` asks the runner to delete it once the new one is stored. Owner only, never on the relay.

## [1.0.0] - 2026-11-26

### Added

- **A session's new worktree gets the repo's install command run in it, by itself** (.specs/space-to-terminal.md "Adding a repo"). When a Code session or a card run makes a worktree and the repo names an install command (what `repoDefaults` reads: `pnpm install`, `cargo build`, ...), the runner runs it there once as a step of the session's start, its output in the session's log. A failure never stops the session: it opens, and its summary carries what failed in the new optional `installError`. A worktree is never installed twice (a marker in its own git dir), and a repo with no install command runs nothing.
- **The IDE's git panel throws away part of a change, keeps what it discards, and lists pull requests** (.specs/ide-git-panel.md). `bareGitAct` takes two new ops: `discardLines` (the picked lines of an unstaged diff, applied in reverse to the file on disk; the index is not touched) and `trashRestore`. Every discard, of a file or of lines, is first kept as a patch in the worktree's own git dir (`factiii-trash`, never the working tree) for two weeks, and `bareGitStatus` lists it as `panel.trash`, each entry with its size. A third op, `discardSize`, changes nothing and answers `trashBytes`: how much that discard would keep, so the app can warn before a large one. The new `bareGitPullRequests` action answers origin's open pull requests from GitHub with the board's connection. An app shows all three only to a runner that sends `panel.trash`.
- **Folders in the runner's stores, and a chat that reads one folder** (the `vaultFolders` feature; .specs/runner-chat-files.md). `vaultFiles` and `vaultSearch` take a `folder` and answer only the files under it. The new `vaultRename` action rewrites files' paths inside one store, which is how a file or folder is renamed or moved (owner only, never on the relay; a synced OneDrive file stays where its folder is). `vaultAsk` takes a `folder` for a new chat: the runner keeps it on the chat (`RunnerAskChat.folder`, the runner's own migration) and every read of every turn, by the runner or the model's tools, stays inside it, whatever a follow-up sends. A folder chat offers no notes, tags or ontology tools. The Vault stays Ollama only.
- **A folder chat writes drafts, asks before any other change, and each store keeps an audit log** (the `vaultChanges` feature; .specs/runner-chat-files.md). In a folder chat a model with tools gets `write_draft` (a text file under the folder's `Drafts/`, written at once) and, on the owner's turn, `propose_changes` (rename, move, remove, replace): the runner checks every file and path against the chat's folder, turns the ask into one question in plain words and changes nothing. The question is kept on the turn's answer (`changes` on `vaultAskPoll` and `vaultChat`), and the new `vaultAskChange` action answers it (`yes`, `no`) or undoes an applied set (`undo`): owner only, never on the relay. A remove is a move into `Removed/<date>/`, never a delete; a question nobody answers for 24 hours is dropped. The new `vaultAudit` action reads or clears a store's audit log (owner only, never on the relay): who, which file, what and when for every read, search, draft, ask, approval and undo, hash-chained, kept in that store's own database (the runner's own migrations `runner_0004_ask_message_changes` and `runner_0005_audit`), so the Vault's log is sealed with the Vault. An answer's sources carry the pages it cites (`pages`).

- **Vault mail keeps a message's id beside its ciphertext** (`ref`), so a device that cannot decrypt a message can ask its sender for it again. An older runner drops the id: such a message can then only show as "Couldn't decrypt".
- **Vault mail respects mute and block** (the `vaultMailRetract` feature). A chat its owner muted gets no push, and someone a block stands with can deliver only without one, so their delete still reaches the owner.
- **The session tools tell apart the agents sharing one session.** A session's tabs can each run an agent, all on its one worktree and branch, and the tools used to see only the session: one agent could not message the other ("That is this session") and `read_session` read only the lowest tab's. `list_sessions` now lists a session's agents when it has more than one (tab, state, what each is doing, `you` on the one asking), and `message_session` and `read_session` take `tab`. A message for a tab goes by that agent's own state into its pane and names the sender's tab, so the answer comes back to it. This runner only; an agent already open reaches the others once its CLI is restarted (the plugin's bridge sends its `TMUX_PANE`).
- **OneDrive on the runner: its folders in Runner Cloud, with nothing at Factiii** (the new `vaultOneDrive` action, the `runnerOneDrive` feature; owner only, never on the relay). The runner signs in to Microsoft itself with a device code: the owner types a short code at microsoft.com, and the refresh token stays on the runner, sealed under Runner Cloud's key in `parts/runner-storage/onedrive.sealed`. The sign-in is read-only (`Files.Read`), so the runner can never change or delete anything in the drive. A picked folder is walked and each file becomes a Runner Cloud file that the store's own ingest reads and embeds; the bytes stay in OneDrive and a download is read from Microsoft a range at a time. Synced folders are checked from Microsoft's change feed when Oakbox asks for the status (at most every 15 minutes) and hourly: a changed file is read again, a file deleted in OneDrive leaves Runner Cloud, and a re-uploaded one keeps its record. A synced file is not deleted or moved from the runner: it leaves with its folder. Personal Microsoft accounts only. Never the Vault. Needs `ONEDRIVE_RUNNER_CLIENT_ID` set on the Factiii server (a public client with device-code sign-in allowed).
- **Sessions name the person holding them, so one person's session is not mistaken for another's** (the `sessionHolders` feature). `list_sessions`, every link's session summaries and the message header show the holder. A `message_session` from a session another person holds waits for the person holding the receiving session, who answers it with the new `sessionMessageAnswer` action; one between a person's own sessions goes in as before. Owner sessions launch with `crossSessionInbound: accept`; members' sessions launch with `refuse` and without Claude Code's `SendMessage`. This prevents mix-ups: every session runs as one OS user, so it is not a security boundary.
- **Nightly backups of the Vault** (`vaultSnapshots`, `vaultSnapshotSettings`, `vaultSnapshotRun`, `vaultSnapshotRestore`, the `vaultSnapshots` feature; owner only, never on the relay). Ciphertext only, with no key: `db.sealed` and the sealed files are copied while the Vault is locked or open, and `keys.json` never is. The folder is the owner's to change (default `parts/store-backups/vault`), kept 7, 30 or 90 days (default 30). A restore needs the Vault unlocked, sets the current one aside, and leaves it locked. Runner Cloud is not backed up: the runner holds its key.

## [0.46.0] - 2026-11-18

### Fixed

- **`message_session` reaches a session whose Claude has not run a turn yet.** A CLI open in a tab reported nothing until its first prompt, which read as "not idle", so the message waited until someone typed into the session by hand. The plugin's SessionStart hook now reports idle as the CLI opens, resumes or is cleared (not after a compaction). A CLI that opened before this, and has taken no prompt, gets the message about 10 seconds after it is first looked at. One that has taken a prompt and reports nothing still waits, since its screen may be a permission prompt. Under Codex the new hook must be trusted once in `/hooks`.
- **An ended session is not started again by another client.** A client that still had the session open (a phone, after it was ended in the desktop app) started it again under its old id when it next linked, so the ended session was back on every client. The runner now refuses to start a launch id (`bare-…`) it ended: "This session was ended". A card's session and the board's own terminal still start again after an End.
- **A waiting message says why it waits.** `message_session` answered "it is on a turn" for every held message. It now says which: on a turn, its terminal not open yet, or a CLI that has not reported what it is doing. `read_session` adds the same as `inboxNote`, and the reason crosses the relay from another runner.

### Added

- **A session can open on a task.** `cardExecute` takes an optional `message` for a terminal session: it is sent to the session's chat once its workspace is ready, the way `start_session`'s opening message is (the `sessionOpeningMessage` feature). The board's first "Start a session" uses it, so the first terminal opens doing something. An app shows that only for a runner with the feature; an older runner ignores the field.
- **`repoDefaults`: the install and dev commands a board's repository names** (the `repoDefaults` feature). Read from the names at the root of the default branch and its `package.json`: the package manager by its lockfile (pnpm, yarn, bun, npm), `dev` or `start` from its scripts, and a few other ecosystems by their marker file (Cargo, Go, Bundler, uv, Poetry, pip). It clones the repository first when it was only just picked. Board Settings > General shows them under the repository; nothing runs them.
- **The Vault mailbox for secure chat.** A person who turns on Vault delivery gets every end-to-end encrypted chat message through this runner: senders' devices deliver the ciphertexts over a direct WebRTC link, they wait in `mail/mail.db` under the runner's folder, and each is deleted once the device it is for takes it, or after 30 days. Factiii's servers hold none of them. New actions `mailHello`, `mailSetup`, `mailDeliver`, `mailFetch`, `mailAck` and `mailStatus` (the `vaultMail` feature), runner-wide and never on a relayed link. Anyone the server vouches as in a secure chat with the owner (`mail` on the link's scope) may deliver, under rate and size caps, and nothing else; reading and emptying the mailbox takes one of the owner's devices proving itself with its own key. The runner proves itself to senders with a mailbox key it makes on first use (`mail/mail.key`) and signs a receipt for every delivery. Its hello also signs the two DTLS certificates of the link it came over, so a device refuses a connection that something in the middle of the handshake relayed. When mail arrives it emits `runner:mail-wake` so the server pushes the owner a contentless "New encrypted message". The mailbox is Node's built-in SQLite, so it needs Node 22.13 or newer; on an older Node the runner works as before and Vault delivery cannot be turned on.
- **`factiii-runner mail-reset`, for a new phone.** The Vault mailbox answers to the first phone that set it up: `mailSetup` naming another phone's key is refused, a linked device cannot fetch under the phone's device id, and each device id keeps the first key that fetched under it. After a new phone, run `factiii-runner mail-reset` on the runner's computer, then turn Vault delivery on from the new phone. Waiting mail and the mailbox key stay. A delivery sent again (its receipt was lost) is stored once: the runner remembers each sender's delivery ids for 30 days.
- **The Browser panel: watch and drive the Chrome an agent is QA'ing in.** A tab of a Chrome started with `--remote-debugging-port` on one of the board's session ports (`$FACTIII_PORTS`) is streamed through Chrome's own DevTools protocol (`Page.startScreencast`), not screen capture: no macOS permission, and it works headless or with the screen locked. New actions `browserList`, `browserAttach`, `browserDetach` and `browserInput` (the `browserPanel` feature), at the Jobs level. The tab rides the simulator's video stream and its one holder, so one person has the simulator or a tab at a time. The encoder is a new host-compiled helper, `native/jpegstream.m`, sharing `native/h264encoder.h` with `simstream`. Needs a Mac runner and Node 22 or newer. Every session is told how to start its QA Chrome so the panel finds it.
- **`message_session { expiresIn }` and `cancel_message { message }`**, so a held message cannot go in after the work was done another way. `expiresIn` (minutes) drops a message that still waits after that long; `cancel_message` takes back one the calling session sent. Both are for a session on the same runner; a message held for another runner still waits up to 7 days.

## [0.45.0] - 2026-11-16

### Fixed

- **Back on superjson 1**, the major every Factiii client and the server encode with. 0.44.0 shipped superjson 2, whose encoding of dates, maps and sets the apps do not read the same way.
- **A model under 3B parameters gets no tools in Ask.** The runner gives tools only to an Ollama model of 3B or more (`MIN_TOOL_PARAMS_B`, read from `/api/show`): Llama 3.2 1B wrote the tool definitions back as its answer. A smaller one answers from the files the runner hands it.

### Added

- **A session's free commands can skip the password for a while.** The "A command needs your secrets" prompt offers the job prompt's durations (Once, 30m, 2h, 8h, 12h). A duration opens a session window: later `factiii-secrets run` commands from that same session that name only keys approved in that prompt run without asking until it ends; any other key, or any other session, asks again. Each run is still on the audit log, naming the window. It ends at expiry, at Lock now (`secretsLock` now ends the jobs window and every session window), at a password change, when the session ends, or at a restart. The runner marks such a request `sessionWindow` on `PendingSecretsAuth`, and `secretsAuthState` lists the open ones as `sessionWindows`; an app shows the durations on a free command only when the runner set `sessionWindow`. A free command's `unlockFor` no longer opens the jobs window.

## [0.44.0] - 2026-11-14

### Added

- **A release reaches the runner within a minute.** The server sends `runner:release` when a new runner version is published (`POST /webhooks/release`, the last step of the release workflow), and the runner looks for the update within 0–60 s instead of waiting for its next check. The GitHub Release is now the first place the runner updates from; npm is the fallback. The regular check runs daily.
- **`aiPrompt` says which model answered.** Its answer carries `model` beside `engine`: the Ollama tag, Claude's model as its CLI names it (an alias like "sonnet" resolved), Codex's when one is set (else null). A Dark Patterns suggestion made on the runner then names that model on the post. Older apps ignore the field.

### Fixed

- **A tunnel whose credential is refused for good no longer retries every 20 seconds.** When frps refuses a tunnel's credential and the runner has no new one (it was revoked or unpaired), the tunnel's keeper stops frpc instead of leaving it retrying the login, and starts it again once the runner gives a credential (asked on the same back-off, 5 min doubling to 1 h). `factiii-unexpose` still stops it.
- **A Vault lock while the Vault was still opening could leave its decrypted database running.** A second lock no longer runs beside one already under way; it waits for it, so the last dump is written and the database process ends.

## [0.43.0] - 2026-11-12

Supported on macOS. Linux and Windows (WSL2) ship the same version and are in beta: tested less often. Works with the web, phone and server of the same day and with older ones: what a side lacks is turned off, so this release needs nothing updated first.

### Added

- **Erase a Vault whose key is lost.** `vaultErase` (owner only, direct link only, with `confirm: 'ERASE'`, protocol feature `vaultErase`) deletes the Vault's key file, sealed database and files, and leaves an empty, unencrypted Vault to set up again. Runner Cloud, its key, the engine and who is let in are not touched.
- **A versioned protocol with the apps and the server.** The runner says what it supports when a link opens (`runner-info` now carries `protocol` and `features`) and when it connects to the server (`runner:hello`, acked with the server's own features; `features` on every heartbeat too). The apps read the app's hello (`client-hello`). Something the other side lacks is turned off cleanly: the runner stops sending the session directory and job-stopped notices to a server without them, and refuses a cross-runner call at once instead of after 60 s; an app hides Activity and refuses an action a runner is too old for, with "Update the runner", before sending it. An `aiPrompt` with a field this runner does not know now says the runner is too old instead of "needs a prompt".
- **Automatic updates, on by default, with a rollback.** The runner looks for a newer release 10 minutes after it starts and every 6 hours, and installs it when no session, job or AI request is running. Before npm replaces anything it packs the running version and copies its folder's own files into `updates/previous/`; if the new version dies before it is up (connected, or 2 minutes alive), the supervisor installs the old one again, puts the files back (never `config.json`, whose token may have rotated) and skips that version from then on. `factiii-runner update status` and `factiii-runner update auto on|off`; `FACTIII_RUNNER_AUTO_UPDATE=0` turns it off. An update the owner approves still runs without a copy, and says so.
- **Linux and Windows say beta** in `setup`, `doctor` (and its `--json`, as `platform.support`), the add-a-runner guide and the release notes.
- **Every simulator in the Simulator panel, not just the running ones:** `simulatorList` lists shut-down iOS simulators too (`booted` on each), `simulatorBoot` boots one, and `simulatorCatalog` / `simulatorCreate` add a new one (an iOS version + device type). The web and phone apps' panels need this version to boot or add a simulator.
- **status.factiii.com hears the machine's health within 30 s.** The status-page heartbeat takes its level from the 30 s low disk and memory watch (it read a full machine health every 10 minutes before) and beats at once when the level changes, so the page shows the runner degraded at warn and critical at critical, and alerts through ntfy, without waiting for the next 2 minute beat.
- **A 24 h chart of memory pressure and disk free.** The health watch's 30 s readings are kept as one slot per 10 minutes (the least disk free, the most memory pressure and the worst level in it), the last 24 hours only, in `health-history.json` in the runner folder (at most 145 slots). `partsList.health` carries `history`, and `memoryPressure` (macOS 100 less `kern.memorystatus_level`, Linux 100 less the MemAvailable share).
- **Top memory consumers.** `partsList.health.memoryTop`: `ps` grouped by what each process is (Claude Code, Codex, dev servers, iOS Simulator, Android emulator, containers, virtual machines, Chrome, ...), biggest first, at most 8, names only. `machineCleanup` with `stop: 'simulators'` and `confirm` shuts the booted iOS simulators down (`xcrun simctl shutdown all`; apps and data stay).
- **What's using space offers each folder's own Free up.** A `usage` dry run now answers the plan too, and every plan item carries `dir` (where it is, from `~`), so the apps offer on a folder exactly the items inside it. On a Mac the simulator runtimes macOS keeps outside the home folder are listed as well (`xcrun simctl runtime list`), as a reading with how to remove one in Xcode.

### Changed

- **Preview links are `https://<name>.factiii.org`, through a Cloudflare Tunnel.** `factiii-expose` connects frpc over WebSocket+TLS to `frp.factiii.org:443` (it was raw TCP to `dev.factiii.com:7443`, a forwarded home port) and prints factiii.org links. factiii.org is not under factiii.com, so a preview never receives a visitor's Factiii sign-in cookies. Links an older runner printed (`*.dev.factiii.com`) keep working until every runner has this release.

- **A public preview link stays up past a week.** Each tunnel's frpc now runs under a keeper that renews its 7-day tunnel credential once a day without restarting it, and logs it in again with a fresh one when frps refuses a login after a drop. The keeper renews with a handle of the tunnel's own, so a link opened from the Ports panel or by an agent that has since ended keeps renewing; it stops with `factiii-unexpose`. Each renewal is one `tunnel-token` audit line (`renew:<name>`).
- **"Runner Storage" is now "Runner Cloud"** in what the runner says (Ask's "Searching Runner Cloud on this runner", the machine health list); the store, its folder and its API are unchanged.

### Fixed

- **Claude's pasted sign-in code and Codex's device sign-in are refused on a relayed board link,** as they already were with no board.
- **The Vault key confirm compares in constant time, and an unlock refuses a key file asking for an unbounded scrypt cost.**

## [0.42.0] - 2026-11-10

Needed by the web and phone apps released the same day: the Vault key and unlock screens, the Dark Patterns screenshot suggestion (`aiPromptInfo`, images on `aiPrompt`), member access None / Jobs / Shell, the runner settings' Accounts / Software / Server tabs and the old-secrets-copy card all call actions only this version answers. Update factiii.com's server before this runner (member levels).

### Added

- **The factiii-ops user owns secrets, jobs and prod SSH** when Factiii Desktop sets it up (one admin prompt); a board's secrets move to it, an old copy left behind is reported (`oldSecretsCopy`) with Remove, and dangerous session jobs wait for the owner.
- **Deploy jobs that share a target wait for each other across boards** (`target` in jobs.json, waiting-target, first in first out), saying who holds it; only the caller gets the start push.
- **Dev VM:** a board's sessions can run in a Colima VM, behind an off-by-default setting.
- **ffmpeg** is an Environment extra, for a preview server's screen-recording trim and HLS copy.
- **An error a Software part would fix names that part,** so the apps offer its Install button.
- **The Vault, encrypted at rest, under one Vault key.** A random 256-bit master key per Vault, never on disk in the clear: wrapped once (AES-256-GCM) under a key derived with scrypt (N = 2^17, r = 8, p = 1, salt and cost stored) from the owner's Vault key, a 160-bit key the runner generates at setup (8 groups of 4 Crockford base32 characters) for the owner's password manager. While unlocked the Vault's database runs in memory (PGlite); on disk is only `parts/vault/db.sealed`, an AES-256-GCM dump written atomically 5 s after the last write (at most 60 s), on lock and on shutdown, and skipped when Postgres' WAL position has not moved. Files are sealed in 64 KiB AES-256-GCM segments with sealed sidecars, so a range read opens only its segments. New owner-only actions, refused on the relay: `vaultKeyStatus`, `vaultKeySetupStart` and `vaultKeySetup` (the new key is shown first and must come back before anything is encrypted), `vaultUnlock` (the Vault key), `vaultLock`, `vaultKeySettings` (the idle lock, default 15 minutes), and `vaultKeyChangeStart` and `vaultKeyChange` (a new key, the master key re-wrapped, nothing re-encrypted; the old key stops working). While locked every Vault action answers `VAULT_LOCKED` (result `code: 'VAULT_LOCKED'`); Runner Storage named alone answers as before. An existing plaintext Vault is encrypted in place on setup: staged, verified by decrypting and loading, then put in place and the plaintext overwritten and removed, finished or undone at the next start after a crash. The web and mobile apps' unlock screens need this release.
- **Images with a Factiii AI prompt.** `aiPrompt` takes optional `images` (PNG, JPEG, WEBP or GIF as base64, at most 2, 5 MB each). Claude reads them inline on its stdin; Codex as `--image` files in the run's own private temp folder, removed after; Ollama in `/api/chat`'s `images`, only on a model that can see (its `/api/show` capabilities, else a known vision name), else it refuses with "This Ollama model cannot read images". The new `aiPromptInfo` action says which engines read them, so the app offers this runner for the Dark Patterns screenshot suggestion. The app keeps a runner from before this off that feature, so it needs this release.

### Changed

- **Keep awake on Windows and Linux too,** not only macOS.
- **The simulator check asks Xcode whether its first-launch setup is done** before calling simctl, so an Xcode update no longer stacks admin password prompts.
- **Three member levels: None, Jobs and Shell.** Jobs is what API gave (jobs, their logs, the secrets prompt, encrypted secret updates) plus the simulator; Shell adds terminals, card AI sessions and file writes. A stored or sent `api` reads as Jobs, `terminals` and `screens` as Shell, so nobody's access moves on upgrade, and `access.json` takes the new shape on the owner's next change. Lowering Shell to Jobs closes the member's terminals and keeps the simulator.
- **No Dangerous jobs permission.** A job marked `dangerous` runs at once for the owner and a member at Shell; a member at Jobs waits for the owner's approval of each call. The old per-member lists are not read, and an app that still sends `{ userId, dangerous }` is told to update. Update factiii.com's server before this runner: an older server reads `jobs` and `shell` as no level.

## [0.41.0] - 2026-11-09

Needed by the web app released the same day: board Settings > General and the runner's Status > Git read and write the runner-root Git connections (`gitConnections`, `gitConnectionId` and the new-terminal default on `getConfig` / `setConfig`, plus `githubListRepos` / `githubListBranches` on a connection), and session rows show each terminal's Chat or Code kind and worktree, which only this version reports.

### Added

- **Git connections at the runner root.** GitHub accounts live once on the runner (Status > Git) and every board picks one with a repository; each board's old token moves into a connection of the same account, and a board moved to a verified connection drops its old token, name and email.
- **What a new terminal starts.** A board picks Claude Code (the default), Codex, a command or a shell, and a new terminal opened on the Terminal starts it in its first tab.
- **Codex in Chat.** A session's chat runs its own CLI, Codex headless as well as Claude. Codex reads CLAUDE.md, trusts each board's clone, takes Standard or Full access per board, and prunes its one-off allow rules once per home.
- **Low disk and memory alerts.** The runner reports its disk and memory pressure; members see a banner on warn and the owner gets a push on critical.
- **Routines.** A runner run ends with its session's answer, the runner watches the session and reports how it ended, and a routine's session gets its X tools.
- **Skills on request.** Sessions learn the names of the skills kept outside the listed folder, and the runner migration carries them.
- **Each terminal reports Chat or Code,** and a Code session its worktree; session start lists only the board panels this machine can serve; the board MCP relay names the session that is asking.

### Fixed

- **Ollama answers follow one rule:** the model asked for while held, else the largest table model held; a runner with no CLI signed in asks before answering with its Ollama model.
- **The IDE says a session's folder is gone** instead of printing the shell, and no stray terminal query replies appear at the prompt on attach.
- **Stored job params have their secrets redacted,** and job SQL is dropped after 30 days.

## [0.40.0] - 2026-11-08

Needed by the web app released the same day: its Skills Run button, the Vault and Runner Storage picker and Routines call board-agent actions only this version answers (`skillRunStart`, the `store` field on vault actions, `runner:routine-due`).

### Added

- **Routines.** A routine the server finds due opens a Chat session on its board with the routine's prompt, acting for its owner. Only the owner's own runner takes it, and it counts toward the board's limit on agent-started sessions.
- **Run a skill from the Skills tab,** and update a library skill to its newest version.
- **Runner Storage.** Files can be kept on the runner without any AI reading them. The Vault is now for Ollama only.
- **`factiii-runner migrate export | import | check`.** Move a runner to a new machine: every board's secrets (sealed under one migration passphrase), the machine-wide skills in `~/.agents/skills`, and a check of which servers that ran on the old machine do not run on the new one. Never moves the runner token; import never overwrites.

### Fixed

- **A board message no longer leaves a session's terminal Claude closed.** A chat turn that closes the terminal's Claude to take its conversation opens it again in the same tab when the turn ends, whether it finished, was stopped or failed. `/resume` goes through the same guard, so two Claudes never hold one conversation.
- **A chat turn shows as Working on the session rail.** It runs in no tab, so the rail used to show Idle while the agent worked.
- **Each session gets its own block of ports** (`FACTIII_PORTS`), so two sessions on one board no longer get the same ones.
- **Signing Claude or Codex in or out on one board updates every board on the runner.**

## [0.39.0] - 2026-11-07

<!-- npm deleted 0.33.0 to 0.37.0, and its automated review blocked 0.38.0 (staged 2026-11-07, still bundling frpc), so neither number can be used. 0.39.0 is the first release without the frpc binaries. It carries the unreleased changes plus the ones below. -->

### Added

- **Updates and installs from GitHub while npm will not serve a release.** "Update" in the app installs npm's latest as before, unless the newest GitHub Release on github.com/factiii/runner is newer: then the runner looks that release up itself, downloads the tarball, checks it against the release's `.sha256` and installs that file. The app never chooses the version or where it comes from. `curl -fsSL https://factiii.com/runner.sh | sh` installs Node if needed and the newest release the same way, then pairs; setup asks before adding anything that starts at login. Re-running it updates a runner, which is how a runner on 0.27.0 gets past npm once.
- **Remote connections and logs, for the runner's owner.** Two actions only the owner can call over their own link: `runnerConnections` lists each open link (account, transport, since when, open terminals), each board the runner serves, the running services (containers, pm2, LaunchAgents with what each one runs, listening ports), the embedder's health and the Vault ingest counts; `runnerLogs` returns the last lines (default 200, at most 2,000) of one of those services' logs, or the embedder's own output. A session summary sent to the owner names who started it. `factiii-runner status` prints `Runner id:` for Factiii Desktop. The apps hide the panel against an older runner. `DISCLOSURE` gains item 10.
- **Short preview links.** `factiii-expose <port> <name>` prints `https://<name>-<tag>.dev.factiii.com`, where the tag is 6 hex of the session id's hash, instead of the whole session id.

- **The IDE git panel writes, the GitHub Desktop way.** `bareGitAct` runs the panel's writes in a session's own worktree: include or exclude files and single lines or hunks (`git apply --cached`, never the working tree), discard, add to `.gitignore`, commit with summary and description (amend while unpushed; no co-author line), undo the newest unpushed commit, revert a commit, create (also from a commit), switch (bringing the changes, or leaving them stashed on the branch as `!!factiii-panel:<branch>`), rename and delete branches, merge into the current branch and abort a stopped merge or revert, fetch, pull, and push or publish, and restore or drop the panel's stash. It never commits, merges, reverts or pushes on the default branch (the space's main branch, and origin's HEAD if that differs), pushes only to the branch of the same name on origin (not the origin/main a session branch starts out tracking), never force pushes, and uses the GitHub connection's token through the existing one-shot helper. A panel showing any other folder only reads, and `bareGitStage` / `bareGitUnstage` now follow the same rule. `bareGitStatus` adds `panel` (what may be written, the branch on origin, last fetch, operation in progress, the stash), and `bareGitFileDiff` gives one file's staged and unstaged diffs. See `.specs/ide-git-panel.md`.

### Changed

- **frpc is no longer in the package.** The four `vendor/frpc-*` binaries (about 16 MB each) are gone, and the tarball drops from 24.8 MB to under 1 MB. The first `factiii-expose` on a machine downloads frp 0.66.0 from its official GitHub release and refuses it unless its SHA-256 matches the value frp publishes, which the runner pins (`card-ai/scripts.ts`). A runner that never shares a port never has frpc. `scripts/fetch-frpc.sh` is removed. `DISCLOSURE` item 3 says so.
- **Starting at login is opt-in, and only at the machine.** Setup's prompt now explains the login item it adds and how to remove it, and defaults to no: `Start this runner at login? [y/N]`. The app can still see the service and turn it off, but no longer turn it on: `serviceInstall` from an app is refused with the command to run instead (`factiii-runner service install`, in a terminal on the machine). The apps' Turn on button is gone. `DISCLOSURE` item 4 says so.

### Fixed

- **The vault embedder rebuilds on Pillow 13.** `EMBEDDER_VERSION` is 2: an embedder installed by an earlier runner reads as missing until it is reinstalled from Parts, and the reinstall takes Pillow `13.0.0` (was `11.1.0`, 110 advisories, 10 critical). Image vectors are unchanged: the embedder's preprocessing gives identical tensors under both versions.
- **The old desktop view's helper is cleaned up.** A runner that once ran the desktop view (removed in 0.37.0 in favour of Screen Sharing over Tailscale) still had `~/.factiii-runner/helpers/FactiiiScreen.app`. On start the runner now removes it, resets the Screen Recording and Accessibility switches macOS kept for it (`tccutil reset ScreenCapture|Accessibility com.factiii.runner.screen`), removes `helpers/` if that leaves it empty, and logs each step under `[cleanup]`. It runs only while the bundle is there, so it happens once. That version installed no LaunchAgent or login item, so there is nothing else to remove.

## [0.37.0] - 2026-10-30

### Added

- **Agents that start and end other agents.** The board MCP gets five tools the runner answers itself: `list_sessions` (every Chat and Code session on the boards you can use here, with its state, mode, card and worktree), `start_session` (Chat or Code on a board, optionally linked to a card, with an opening message), `message_session`, `read_session` (recent transcript, and branch, dirty files, ahead/behind for Code) and `end_session` (stops it and removes its worktree, keeping the branch unless `deleteBranch`; refused while it holds uncommitted work or unpushed commits unless `discard`). An agent can do only what the person its session acts for could do by hand on that board, cannot end its own session this way, and can have at most 5 sessions it started running per board. Each start, message and end is in the audit log as "via MCP", naming the calling session. This runner's sessions only for now. The plugin's new `board-sessions` skill tells agents how to use them.

- **/resume and shared commands in the session chat.** Three actions: `bareChatConversations` lists every conversation Claude Code or Codex recorded for the session's folder (from `$CLAUDE_CONFIG_DIR/projects` and `$CODEX_HOME/sessions`, read only: which CLI, title, when, how long, model, last message); `bareChatResume` carries one on with its own CLI (`claude --resume <id>`, `codex resume <id>`) in the session's first idle tab, after closing the agent open there, and a Claude one becomes the chat's conversation; `bareChatCommand` runs `/clear`, `/model` and `/compact` the way the session's CLI takes them (the headless Claude's next run, or typed into the Claude or Codex open in a tab). Codex has no `/model` from the chat, and says so. Stop (`bareChatInterrupt`) now also reaches a Codex tab.

- **Nuke a runner.** `factiii-runner nuke`, and Runner Settings > Danger zone > "Nuke this runner" on web, desktop and mobile, erase everything the runner holds: every board's secrets store and the runner's keychain entry, every board folder and the rest of the runner home (worktrees, vault, scratchpads, drops, backups, logs, jobs, audit log, config and pairing), every runner tmux session and its processes, the simulator stream, keep-awake and the service. A Mac with the lid-closed grant gets lid closed turned off (`pmset -a disablesleep 0`); the grant itself, `/etc/sudoers.d/factiii-pmset`, is root's, so the plan and the last line say to remove it in Factiii Desktop (Lid closed → Remove). It first shows what will go, naming each worktree with uncommitted or unpushed work, the secrets count and the backups, and asks for the phrase `ALL WILL BE DELETED`, typed exactly (`--confirm "ALL WILL BE DELETED"` for a script; there is no `--yes`). The runner checks the phrase and that the owner is asking, on a direct link; members, agents and the board MCP cannot reach it. It unpairs on the server first (the runner's record is removed, so it leaves every rail and its token stops working), then stops, erases and exits for good. Each step can be run again after a crash and finishes the job. It refuses any folder that is not this runner's home. The CLI then offers `npm uninstall -g @factiii/runner`.

- **Lid closed follows keep-awake.** On a MacBook, Automatic and While plugged in now keep the Mac awake with the lid shut while they hold, and let it sleep when they let go: the runner sets `pmset -a disablesleep 1` and `0` itself with `sudo -n`, so it works with the Wi-Fi gone. It needs a one-time grant set up in Factiii Desktop (Status > Ready to be a server > Keep awake > Lid closed > Set up, one macOS admin prompt): a sudoers drop-in, `/etc/sudoers.d/factiii-pmset`, that allows only those two commands without a password, checked with `visudo` before it goes in. Without it nothing changes: the hold is caffeinate only and Status says "Set up in Factiii Desktop". Watchdogs turn it off on runner start when nothing holds it, on exit, after a crash (a small watcher waits on the runner's pid), on battery under 15% and when the Mac runs hot. It never turns off a Lid closed set by hand from Factiii Desktop.

### Fixed

- **A renamed space is named by its name, and its terminals keep working.** The runner keeps each board's space name in `spaces.json` (from `runner:space-renamed` and from the server's answer to `runner:board-names`, asked on every connect, which also catches a rename made while the runner was offline) and says it wherever it names a board: its logs, the member-level lines in the audit log, `factiii-runner status`, the CLI's output, `factiii-secrets list`, the session hook, and the apps' Running jobs and Settings → Runners lists. Sessions get `FACTIII_SPACE_ID`, and the CLI resolves the board's slug now from it (or from the old slug a terminal still holds), so `factiii-runner secret set`, `runners` and `audit` work in a terminal started before the rename without a restart. The CLI pins a runner's recipient by space id, carrying an existing pin by slug over on first use.

### Removed

- **The paste pairing flow.** `factiii-runner setup` and `connect` pair by code only (QR code, short code, approve link), which the Factiii server has answered since 2026-10-16 (runner 0.27.0). A server without `runners.startPairing` now fails the pairing instead of falling back to "paste the token shown in the browser".
- **`secureLock`, `secureSetPassword` and `secureClearPassword`.** Only apps from before the connection password was removed (0.22.1) sent them. `secureStatus` and `secureUnlock`, the one unlock a runner that had a password still needs, are unchanged.
- **`factiii-runner password --clear`.** The flag did nothing; run `factiii-runner password`.
- **The `NEED_SECRETS:` deploy marker.** A deploy skill reaches secrets with `factiii-secrets run` only. A skill drafted before `factiii-secrets` existed (August 2026) has to be drafted again.
- **The names-only `factiii-secrets list` reply.** The runner sends each key with its status (`entries`), and the CLI reads only that.
- **`factiii/card-*` branches no longer hold a worktree name.** Work branches are `card/` and `terminal/`; an old `factiii/card-*` branch is left as it is.

## [0.36.0] - 2026-10-28

### Added

- **Declared dual-use on npm.** npm pulled 0.28.0, 0.33.0 and 0.35.0 as malware (GHSA-9j83-qj34-g5vc). A runner is a remote shell with screen control, tunnels and a login service, which is what npm's dual-use policy is for. The package now carries `"contentPolicy": {"class": "dual-use"}` and a `DISCLOSURE` file that says what each of those does and how the owner controls it. Releases are staged and go live when the owner approves them on npm with 2FA. Nothing changes for people installing it.

- **Tart, for macOS virtual machines.** Runner > Status gets a Virtual machines row with an Install button, and "Run this board on this computer?" offers it as a choice: a fresh macOS to try the desktop app or a runner on. Tart's Homebrew tap no longer installs, so the runner downloads the pinned 2.41.1 release, refuses it unless Cirrus Labs signed it, and puts it in `~/Applications` with a link in `~/.local/bin`: no Homebrew and no password. Apple silicon only (checked on the hardware, so an x64 Node under Rosetta still qualifies); an Intel Mac's row says to install it by hand.

- **The IDE follows the agent.** A terminal session's IDE (file tree, editor, watcher, Source Control) is on the folder its agent is working in: every few seconds the runner reads the last folder the session's conversation records (the terminal Claude's, else the chat's own) and moves the IDE to that folder's project (its git top), inside the space. An agent can also move it with the board MCP's `set_work_path`, which holds until the agent moves again. Source Control shows whenever that folder is a git checkout, and with no folder seen yet the IDE is on the session's worktree or the board's workspace, never the space's own root.

- **Card links on sessions.** A terminal session can be linked to a card on its board, and the link changed at any time: from the app (the session header shows the card, with Link card and unlink) or by any agent through the board MCP, whose tools now include `link_card`, `unlink_card` and `session_card`. The runner answers those three itself (it holds the sessions), in front of the server's tools; every session it starts carries `FACTIII_SESSION` so `factiii-board-mcp` can say which session is asking. A card shows a session linked to it as it does one started on it.

- **The chat view of a session.** Four actions (`bareChatTranscript`, `bareChatSend`, `bareChatInterrupt`, `bareChatToTerminal`) let the app talk to a session's Claude as a chat. The chat runs its own Claude, headless (`claude -p`), one run per message, each resuming the session's conversation, which is kept with the session (`agentSessionId`) so a restart carries on with it. Messages sent during a turn run together as the next one, Stop ends the turn, and a failed turn (Claude not signed in) says why. The terminal is the backup: `bareChatToTerminal` resumes the same conversation in Claude's full screen, in the session's first tab idle at its prompt (after the running turn, if any), and the next chat message closes that Claude again (found from Claude Code's own session records, `$CLAUDE_CONFIG_DIR/sessions`) and carries on from what it did. The chat reads the conversation's transcript a line at a time, whichever of the two ran it.

## [0.35.0] - 2026-10-25

### Added

- **Automatic keep-awake.** Keep awake gets an "Automatic (while terminals or jobs run)" choice: the runner holds `caffeinate` while an agent session is working or a job, deploy or install is running, and lets the Mac sleep 10 minutes after the last one stops. It checks every 30 seconds and takes the hold again when work resumes. Mac only for now; a lid-closed Mac still needs `pmset disablesleep` from Factiii Desktop. A runner older than this treats Automatic as "until turned off".
- **Every client re-counts "N secrets missing" after any secrets write.** The runner emits `secrets-changed` once a write to the store lands (set, unset, files, import, inbox approval), so a key added from the phone, another window, the CLI or a backup import clears the badge everywhere, not only in the window that made it.
- **The way in when Factiii is down.** With the status page on (`factiii-runner status-page set`), each heartbeat also carries this machine's Tailscale name, address and user, read from `tailscale status --json` (read only; the runner never installs or starts Tailscale). The status page shows them only on its access-controlled admin view.

### Fixed

- **End frees a session's name even after a restart.** End used to do nothing when the runner had lost the session from memory (a restart or update that did not bring it back), so its worktree, branch and tmux sessions stayed and New terminal said the name was "already in use". End now tears down from the stored record, or from where the session's tmux panes sit, and says when something could not go (a branch with commits no remote has is kept on purpose).
- **Leftovers are swept at startup.** Terminal worktrees and their branches that no record or live session holds are removed when the runner starts, with any `terminal-bare-*` tmux session inside them. Only trees that hold no work: no uncommitted or untracked file, no ignored `.env*`, no commit a remote lacks, and nothing changed in the last 10 minutes.

## [0.34.0] - 2026-10-25

### Fixed

- **The package no longer ships code that reads a `.env` file.** npm pulled 0.28.0 and 0.33.0 as malware (GHSA-9j83-qj34-g5vc), and the change both had over 0.27.0 is the bundled `embedder/app.py`, which opened the `.env` two folders above itself (in the monorepo, the file of server secrets; in an install, a path that does not exist). The cloud embedder's `start.sh` now copies its two keys into the environment, `app.py` reads no file, and a test keeps any bundled Python from opening one again. `python-dotenv` is gone from the Linux embedder's packages.
- **A missing binary no longer crashes the runner.** `spawn redis-cli ENOENT (Unhandled 'error' event)` crash-looped mac-mini-m6 for 40 minutes on 2026-10-25, with Homebrew off the PATH. Every process the runner starts now has an `'error'` listener; without redis, live agent status is just off.
- **A password on a board with no secrets store says so** ("This board has no secrets store yet…") instead of `ENOENT … age-identity.enc`.

### Removed

- **The runner no longer installs Tailscale or joins a tailnet.** That took the owner's password for `sudo`, started `tailscaled` as a system service and read `TAILSCALE_AUTH_KEY`: root work that belongs to Factiii Desktop, not an npm package. The runner still reports whether Tailscale is installed and this Mac's Tailscale address (Ready to be a server, the Environment list), and the Environment list says to install it with the desktop app or by hand. A client that asks a 0.34 runner to install `tailscale` gets that answer as an error.

## [0.33.0] - 2026-10-24

### Added

- **Heartbeats to status.factiii.com**: `factiii-runner status-page set <url>` (token from `FACTIII_STATUS_TOKEN` or asked for) sends this runner's name, version and machine health level every 2 minutes to a status page outside Factiii, so it shows there and an alert goes out when it stops. Checked with one beat before anything is saved; `status-page off` and `show`. Off by default.
- **Ready to be a server covers the way in**: whether the screen locks by itself (a locked Mac shows only its lock screen in the desktop view, and macOS refuses typed keys there), Factiii Screen's Screen Recording and Accessibility, macOS Screen Sharing, and Tailscale. The desktop view's status says when the Mac is locked and carries its Screen Sharing address (`vnc://<Tailscale address>`), the way in past the lock screen and when Factiii is down.
- **Keep-awake** (Runner Status > Ready to be a server): the owner keeps this Mac awake from any device for 1, 2, 4 or 8 hours, until a clock time (8:00 is tomorrow's once it has passed), or until turned off, with the screen on too if asked. It is the runner's own `caffeinate`, ends with the runner, and is taken back up after a restart (an update). New owner-only action `keepAwakeSet`: a client that sends it to an older runner gets `Unknown board-agent action`.
- **Ready to be a server**: machine health reports automatic login, FileVault, sleep on power, restart after a power cut, wake for network access, whether the Mac is a laptop, and lid-closed keep-awake (`pmset disablesleep`, set from the desktop app). Read without admin; nothing is changed.
- **Free up space clears the tools' caches, not only what the runner made.** Each pnpm store version is pruned by the pnpm that owns it (only packages no project links go), and npm's cache, npx's downloads, Homebrew's downloads and old versions, Xcode's DerivedData and the container build cache (OrbStack or Docker) are cleared with their own commands, by id, never by a path. Each shows its size ("up to" for a prune). npx's downloads wait while anything runs from them (a dev server, a mobile build job), and DerivedData while an `xcodebuild` or an EAS local build runs. A full disk is usually these caches, not the runner's own files.
- **What's using space.** `machineCleanup` with `usage: true` weighs the biggest folders under the home folder (each board's clone, workspace, worktrees and job checkout apart) and labels them ("Tart virtual machines"). A reading only. It takes up to a minute on a full disk, so it is asked for apart from the plan.

## [0.32.0] - 2026-10-24

### Added

- **Status lists pm2 processes, login agents and the embedder's health.** pm2 processes show their state, uptime and restart count. An errored one is critical, and a stopped or crash-looping one warns. The user's LaunchAgents show running, not running with the last exit code, or not loaded. The production embedder (`services/embedder`) is asked for its own `/health` ("Model loaded · Neural Engine"). Listening ports fold into the row of the process that runs them, and listeners are named by what they run (`react-native start`, `GradleDaemon`) instead of `node` or `java`. Rows carry a level, so the Status tab puts whatever is wrong first. Reading Status never starts a pm2 daemon.
- **The Status tab's Services read at a glance.** One line says all is fine or names what needs attention. Rows are in sections (Needs attention, Kept up by pm2, Containers, Login agents, Other servers), idle login agents fold behind a Show toggle, and a row opens to its full detail. The list reads again every 30 s while Status is open, says when it was read, and has a Refresh button. The step's header reads To do while something needs attention.
- **Status says when the container engine is down.** When the `docker` CLI is installed but cannot reach its engine, Status shows one warning row named for the engine (OrbStack, Colima or Docker, from `docker context show`) instead of the containers silently vanishing. Before this, an engine stopped by a full disk showed nothing in Status. A machine without the CLI gets no row.

### Fixed

- **The OneDrive index no longer outlives the runner.** It ran detached and only the runner's own stop killed it, so a runner that was killed (a failed update) left it running, holding its port; the next start began a second index on a new port. The index now exits when the runner that started it is gone (it watches its stdin), and a start stops a leftover found in the index's pid file.

## [0.31.0] - 2026-10-23

### Added

- **The owner can clear the audit log** (Runner Status > Audit > Clear log). The old log is kept beside the new one as `audit.cleared-<time>.jsonl`, and the new log opens with a line saying who cleared it and how many entries were kept.
- **Sessions know what the board can show.** Every session is told about the Simulator and Desktop panels (Simulator.app is not needed), that dropped files land in `$DROPS_DIR` (new) and are untrusted, that Metro must use a port from `$FACTIII_PORTS`, and that messages from other sessions are teammates, not the user.

## [0.30.0] - 2026-10-23

### Added

- **Machine health reports CPU load, memory in use and what is running**: the 1-minute load per core, used and total memory, Docker containers and the servers the runner's user has listening on a port, so the Status tab can show them. CPU load is shown only; it never refuses anything.

### Fixed

- **The Simulator panel works on Xcode 27.** Xcode 27.1 moved SimulatorKit out of `Developer/Library/PrivateFrameworks` into `Contents/SharedFrameworks`, so the stream and touch helpers could not load it and the panel stayed black. Both now look in the new place too.

## [0.29.0] - 2026-10-23

### Added

- **A renamed space keeps its board.** The runner remembers each board by its space id. When the space's name, and so its slug, changes, the board's folder moves to the new slug (the old name stays as a link, so worktrees and open terminals keep working) and its member levels move with it.
- **Machine health counts processes** (macOS): the runner user's processes against the per-user limit, warning at 80% and critical at 95%, in the app, `parts list` and `doctor`. The runner checks every 10 minutes and logs a change of level, and a self-update the OS refuses says "process limit reached" instead of failing silently.

## [0.28.0] - 2026-10-22

### Added

- **Parts.** `factiii-runner parts list | add | remove | start | stop` and the parts list in the app (Runner Settings > Setup > Environment): terminals and boards, Claude, Codex, secrets, OneDrive search, simulator and local AI (Ollama). Each part installs only what it needs, in the background from the app; remove uninstalls only what the runner installed.
- **The Vault part.** Keeps files on this machine with the cloud vault's tables (generated from the server's Prisma schema) in PGlite, run in its own process only while the vault is in use. Devices list, search, add, download and delete files over the direct link only, never the server's relay. The owner lets people from their shared vault on Factiii in, from the Vault part's row.

### Changed

- **`factiii-runner setup` installs and pairs only the connector.** It lists the parts and offers no tool installs. `doctor` requires only the connector's items; every tool is optional, named by its part.

## [0.27.0] - 2026-10-16

### Added

- **Dangerous jobs wait for the owner.** A job that `jobs.json` marks `dangerous` (today `db-read` and `db-write`) runs at once for the owner, a terminal on the runner, or a member the owner gave the new Dangerous jobs permission. Any other member's call waits for the owner to approve it on their phone or in the app, and is denied after 10 minutes without an answer.
- **`factiii-runner setup` pairs without pasting a token.** It prints a QR code and a short code and waits while you approve it in the app or on factiii.com. The paste flow stays as a fallback.
- **The always-on service can be installed and removed from the app** (Runner Settings > Setup), not only with `factiii-runner service`. A remove sent through the service's own runner keeps the runner running until it exits.
- **The attention badge** names what needs the owner: offline, setup failed, missing secrets, repository not connected, no jobs, update available.
- **Each terminal session reports a live activity line and git counts,** and several agents in one session's tabs roll up into one state.
- **The runner keeps its own Claude Code and Codex homes,** set at startup, and cleans what older runners left in the default ones. A SessionStart hook tells every board-terminal session where it runs.

### Changed

- **GitHub auth puts no token in any remote URL.** Sessions get the token from the runner through a credential helper (`factiii-secrets git-credential`), and existing clones are migrated.
- **OneDrive disconnect deletes the Graph subscription** in the index service.

### Compatibility

- The web and mobile apps in this release send the service, attention and dangerous-approval actions. An older runner answers that it does not know the action.

## [0.26.2] - 2026-10-15

### Fixed

- **A sign-in or failed Ask Board row in Running jobs can be closed.** A new `activityDismiss` action (Terminals level by default, like cancelling a Codex sign-in) removes it, and a sign-in row also expires after 20 minutes, so a CLI that never exits cannot leave it stuck. The web app's X needs this runner; an older one answers that it does not know the action.

## [0.26.1] - 2026-10-14

### Changed

- **Claude and Codex let `factiii-secrets` run without asking first.** The runner adds an allow rule for `factiii-secrets run` and `factiii-secrets list` to Claude's user settings and writes `~/.codex/rules/factiii.rules`, for every session on the machine. The owner's password prompt is still asked before every `factiii-secrets run`; this only stops the CLI's own check (and Claude's auto mode) from refusing the command before the owner is asked. A command chained before or after it still gets the CLI's check, and `tunnel-token` is not allowed. A settings file that is not plain JSON is left alone.

### Compatibility

- The server in this release refuses a runner token with no expiry, and pairing from a CLI before 0.26.0. Runners on 0.26.0 or later are not affected; an older runner must be updated and paired again.

## [0.26.0] - 2026-10-13

### Changed

- **BREAKING: each board member gets one access level, and every member starts at None.** The two switches "Allow API access" and "Share terminals", and sharing a runner with a board, are gone. The owner gives each member of a board one level in Runner Settings > Access: None, API (jobs, the secrets prompt, encrypted secret updates), Terminals (also terminals and AI sessions) or Screens (also the simulator and the desktop view). The levels are kept on the runner. After the update nobody but the owner has access until the owner gives levels again, and the app and the server must be updated with the runner.
- **BREAKING: `job`, `secret set` and `audit` need `--runner`.** Each call names the runner it is for, by name or id, with `--runner` or `FACTIII_RUNNER`; without one the command stops. The server no longer picks a runner for a board, so a member's own runner cannot receive another member's calls or secret updates. Inside a runner session nothing changes. The server must be updated with the CLI: an older CLI is refused with a message to update.
- **BREAKING: a secrets backup opens with its passphrase alone, and older backup files cannot be opened.** A backup now holds the board's secrets sealed under the backup passphrase; the board password is no longer needed to open one. A backup made by an earlier runner is refused with a message to make a new one, so export again after updating. Keep the file and its passphrase apart: together they open every secret in it.
- **`factiii-runner backup restore` asks for a new board password.** It creates the board's store under that password and writes the backup's secrets into it. It still refuses a board that already holds secrets.
- **A runner process that is killed exits with a failure.** The supervisor exited 0 when its worker died of any signal. It now exits 0 only for an interrupt, a terminate or a hang-up, so a service manager restarts a runner that was killed, for example for lack of memory.
- **`factiii-runner doctor` is a checklist.** It lists what the machine needs by feature, marks each item required or optional, and offers to install what needs no administrator. For the rest it prints the exact command. `--no-fix` and `--json` ask nothing.

### Added

- **`factiii-runner service install | status | remove`** keeps the runner running: it starts at login and restarts after a failure, with a LaunchAgent on macOS, a systemd user service on Linux and a scheduled task on Windows. `factiii-runner setup` offers it at the end. The service writes `logs/runner.log` in the runner folder, kept under 10 MB with one older file beside it. Sleep, power and automatic login settings are explained and never changed.
- **`factiii-runner runners`** lists the runners open to you on a board: yours, and the ones whose owner gave you API access, each with its id, its name and whether it is online.
- **One person at a time has the simulator or the desktop view.** The runner sends video to the person who has it and refuses input from anyone else; the app shows who that is. A member needs the Screens level.
- **A member with no level has no connection.** The runner refuses a link from a member who has no level on any board, and closes a member's open link, terminals and video when the owner takes their last level away.
- **Import secrets from a backup into a board.** Runner Settings > Secrets > "Open a backup" > "Import into this board": tick keys and files, choose for each one the board already has, and the runner writes them under the board's password.
- **Change one key inside an env file secret** without replacing the file (Runner Settings > Secrets > Files > "Edit keys"). The app sees key names and the last four characters only.
- **The app can show which tools are present.** A new read action reports each tool the runner needs as present or missing, and whether Initialize installs it.
- **Disconnecting GitHub revokes the token at GitHub** and removes it from the checkouts' remotes. The app says when the revoke did not happen.
- **A terminal takes any dropped or pasted file,** not only images, up to 100 MB.
- **The runner mints and refreshes the embed token** that the OneDrive index now needs to reach the server.

### Fixed

- **A fresh Linux machine can create its key.** The runner read "no such key" from the keyring as a broken keyring on Debian 12 and never created one.
- **Tools installed under the runner's own folder are found on Debian.** `claude` and `codex` installed with npm and were then reported missing.
- **Reconnecting GitHub updates the token in existing checkouts at once.**

## [0.25.0] - 2026-10-12

### Added

- **The owner can push an encrypted vault backup from the mobile app to this runner.** Backups are stored under `vault-backups/`, the newest 3 are kept, with a 512 MB cap, and only the owner can write, list, read or delete them. The runner never holds the key. An older runner answers these with "Unknown board-agent action", so update the runner before using it.

## [0.24.0] - 2026-10-11

### Changed

- **`factiii-runner setup` pairs first and finishes in seconds.** It no longer installs the host tools before opening the pairing tab. Whatever the machine is missing (git, tmux, redis, the agent CLIs) installs the first time you open a space on the board, where the progress and any failure show, with a Try Again. `factiii-runner setup --tools` runs the same install from the terminal.

### Fixed

- **A slow machine can finish installing its tools.** On a macOS version Homebrew no longer ships prebuilt packages for, tmux and its dependencies compile from source, which ran past the 15-minute limit and ended setup. A Homebrew install now gets three hours, and the log says "Still working" each minute it is quiet.
- **One tool that fails to install no longer stops the others.** The rest still install, each failure is tried once more, and the error lists every tool that is still missing.

## [0.23.2] - 2026-10-11

### Security

- **A link the server vouched nothing for is refused.** Every connection reaches the runner with a scope from the server: the owner, or a member and the boards they may use. One that arrived with no scope was served as the owner, left over from before runners could be shared, so a server that omitted it would have handed any peer full control. The runner now answers no such link, nor one whose scope names a role it does not know. Factiii's server has always sent the scope, so nothing changes for a runner paired with it.

### Changed

- **The runner's GitHub connection is `GH_TOKEN`.** A job or `factiii-secrets run` that asks for `GH_TOKEN` or `GITHUB_TOKEN` now gets the token from the runner's own GitHub connection (Setup > Sources) when Secrets holds no such key, so a board no longer needs a second GitHub token typed in. A `GH_TOKEN` already stored keeps being used; remove it to switch to the connection. The Secrets tab shows the key as "from GitHub connection".
- **The GitHub connection can push workflow files.** It now asks GitHub for the `workflow` permission as well, without which GitHub refuses any push that touches `.github/workflows`. An existing connection keeps its old permissions: disconnect and reconnect GitHub in Setup once to get it.

### Added

- **The owner can open a backup in the app.** Runner Settings > Secrets > "Open a backup": drop a backup file, type its passphrase and the board password from the day it was made, and the runner opens it and lists what it holds. Each secret shows only its last four characters (nothing at all for a value under 12 characters); a click copies the full value. File secrets are copied when they are text and saved as a file when they are not. Owner only, never over the relay, written to the audit log with the names shown, and a wrong board password counts against the guess limit. No board is read or changed. Needs the web app from the same release: an older runner answers `Unknown board-agent action: secretsOpenBackup`.

## [0.23.1] - 2026-10-10

### Added

- **A terminal's public links show beside it.** `factiii-expose` now records which terminal opened a link, and the runner reports each terminal's live links with its session, so the Sessions list in the app shows them under the terminal that made them. A link opened before this update, or one whose tab has since closed, is still listed under Public ports only.
- **Source Control shows what a branch changed.** A new "Branch changes" section lists every file the session's branch has committed since it diverged from another branch, with a picker for which one (the branch the session was cut from by default). The lists above it still show only what is uncommitted.
- **The owner can back up a board's secrets.** Runner Settings > Secrets > "Back up secrets" saves the board's secrets folder, already encrypted, sealed again under a backup passphrase you choose; `factiii-runner backup export <board>` does the same on the runner. Restoring (`factiii-runner backup restore <board> <file>`) needs the file, that passphrase and the board password, and only writes into a board that has no secrets. Owner only, never over the relay, and written to the audit log.
- **The owner can see and control the runner's Mac from the app.** A screen button in the Sessions list opens the Mac's desktop over the session window, with mouse and keyboard. Owner only, whatever the member switches say. The first time, someone at the Mac turns on "Factiii Screen" under System Settings > Privacy & Security > Screen Recording (to see it) and Accessibility (to control it). It shares the video link with the simulator panel, so opening one stops the other. Not in the phone app.

### Fixed

- **The `factiii-runner` command is installed again.** npm checks a package's `bin` before `prepublishOnly` builds `dist/cli.js`, found no file there on a clean CI checkout, and published 0.23.0 without the command. `bin` now points at a small committed `bin/factiii-runner.js` that loads `dist/cli.js`. 0.23.0 was never served; 0.23.1 carries everything listed under it.
- **A restored terminal no longer comes back with a dead pane.** After a reboot, two boards restoring their tabs at once could each add a pane to the same tab; the extra one sat there as "Pane is dead" with nothing in the app to close it. Boards now restore one at a time, a restored tab is reduced to its one pane, and a tab a neighbouring board rebuilt is finished by the board that owns it.

## [0.23.0] - 2026-10-10

### Changed

- **Each board has its own secrets password.** One password used to open every board's secrets on a runner, so changing it from one board changed it for all of them. Each board now keeps its own key in `<board>/secrets/`, its password opens that board only, and wrong guesses on one board no longer lock out another.
- **Nothing to re-enter.** Every board that already stores secrets keeps today's password. The first time each one is unlocked after the update, it gets an encryption key of its own and its secrets are re-encrypted to it, so no two boards share a key. A board with no secrets yet sets up its own password the first time you open Secrets.
- **Changing a board's password also replaces its key.** The board's secrets are re-encrypted to a new key under the new password, and any open unlock on that board is closed, so the old password opens nothing there afterwards. Other boards keep their passwords.

### Fixed

- **An ended terminal session frees its name.** End deleted only the branch the terminal had checked out, so a `git switch` inside the terminal left `terminal/<name>` behind and the name stayed taken. End now removes that branch too, and still works when the session's directory was already deleted by hand.
- **A leftover branch no longer holds a name.** A `terminal/<name>` branch with no worktree counts as taken only while it has commits that are on no remote.
- **An ended session's folder is always deleted.** When git refused to remove a session's worktree, the error was swallowed and the whole folder stayed on disk, `node_modules` and all (several GB each). End now deletes the folder itself when git will not, only ever inside the board's worktrees folder.
- **End never discards commits you were not looking at.** A session branch the terminal had switched away from is kept when it holds unpushed commits, and its name stays taken until they are pushed or the branch is deleted.

## [0.22.1] - 2026-10-08

### Changed

- Republished: the release workflow reported 0.22.0 as published, but the npm registry never served it; 0.22.1 is the same code.
- **The GitHub and OneDrive connections no longer lock behind the connection password.** `<board>/.creds/github.json` and `onedrive.json` are now sealed under the machine keychain key alone, the same way the pairing `config.json` is. A runner with a password set used to come up locked after every restart and could not clone, fetch, deploy, merge, index OneDrive or show the connected GitHub user until someone typed it. It now does all of that from the moment it starts.
- **Existing files are converted, once.** A connection file from an older runner is rewritten under the keychain key the first time it can be read: at start when no password is set, and after a single unlock when one is — for every board together. A runner upgraded while locked reports those files as locked ("N saved connection files are still locked…"), in the console, in `factiii-runner status` and in Runner Settings → Secrets, and paths that need the repository say the same instead of "no repository connected". A save over a still-locked file is refused rather than replacing it. The old file is replaced only after a successful decrypt, by temp file and rename.
- **`factiii-runner start` asks for the password only when a file still needs it**, and `setup` no longer asks for it at all: pairing never depended on it. The relaunch after a self-update never asks at the terminal, whether or not there is one (the supervisor marks its relaunches, and a version that has never started on this machine counts as one too, because the update that brings this change in is relaunched by the old supervisor): it connects with those connections locked and says how to unlock, so approving an update from the app cannot leave the runner offline at a prompt nobody sees.
- **The runner tells its owner when it is waiting for that password.** On channel open it sends its owner the same `runner-secure` frame an unlock broadcasts, and the web and mobile apps show the unlock box in the update banner area, on any page, instead of only inside Runner Settings. A runner that started locked also watches for an unlock done by `factiii-runner password` in another process and then tells its clients and starts the OneDrive indexes that were waiting.
- **The vault file is retired.** When no file is left in the old envelope — at start, or right after the one unlock — `vault-key.json` is renamed to `vault-key.retired.json` and the runner has no password. A runner with a password set and nothing sealed under it loses the password at start without being asked. A file that will not decrypt is left in place, named on the console, and keeps the vault until that board is reconnected.

### Removed

- **The connection password.** It can no longer be set or changed: `secureSetPassword` is refused, `secureLock` only answers with the status, and `factiii-runner password` no longer sets one. What remains is the unlock a runner that had a password needs once after updating: the terminal prompt at `start`, `secureUnlock` (and `secureClearPassword`, which now does the same) from the app, or `factiii-runner password` on a host with neither.

### Fixed

- The stray-plaintext sweep sealed a plaintext `config.json` in the vault envelope, which the pairing reader cannot open: a runner whose board settings were read before its pairing config lost its pairing. The sweep now writes the keychain envelope for every file it touches. In a normal `start` the pairing config was read (and converted) first, which hid this. A `config.json` an older runner already left that way is converted back at start.
- `factiii-runner password` told the owner to run `factiii-runner unlock`, a command that does not exist.

**Old clients keep working.** `secureStatus`, `secureUnlock`, `secureLock`, `secureSetPassword` and `secureClearPassword` keep their payloads and answer as above. `passwordSupported` is true only while files are locked, so an older client shows its unlock box then and never offers "Add password"; `ready` is false only then or when the keychain is unusable. The `runner-secure` frame on channel open is ignored by a client that does not know it at that point.

## [0.21.0] - 2026-10-04

### Added

- **Ask Board keeps many conversations.** A board's assistant now holds several conversations at once, each with its own CLI thread, answering in parallel. They are stored in the space's redis and survive a closed panel and a runner restart. New actions: `boardSessions` (the list), `boardSessionUpdate` (rename, topic, archive) and `boardSessionDelete`; `ask`, `boardSession`, `resetBoardSession` and `boardHandoff` take an optional `conversationId`. A terminal handoff takes one conversation out of the assistant instead of clearing the only thread.
- **Ask Board takes images.** A question can carry up to four PNG, JPEG, WEBP or GIF images in the `ask` payload. Claude receives them inline; Codex receives them as files written to the space's `drops/` directory for that run and deleted after it. The runner re-checks count, type and size and stores only a count.
- **Ask Board can propose assigning a card.** The board context lists the board's members and the prompt teaches an `assign` action. The runner still applies nothing: the client applies approved actions with the user's own session.
- **Every session is told which directories are its own.** Terminals and card sessions get `WORKSPACE`, `BACKUPS_DIR`, `BUILDS_DIR` and `FACTIII_SPACE`, and the plugin ships a `factiii-workspace` skill that tells Claude and Codex to work in their own worktree and where build output and files for the user go. `FACTIII_SPACE` is also the CLI's default for `--space`, so `factiii-runner job <name>` inside a session targets that session's board.
- **The link report names the route a link settled on.** `runnerLinkReport` carries the selected ICE candidate pair, which the server counts by day so an admin can see how often a link needs a TURN relay.

### Changed

- **"Ask AI" is "Ask Board"** in the running-jobs row and the handoff terminal's title.
- The assistant's prompt has it ask before reporting what a review changed, and report only what the client lists as applied.

**Old clients keep working.** One that sends no `conversationId` gets the most recently used conversation, and an image payload from a new client is ignored by an old runner. Terminals open at upgrade time read as stale once, because the new variables and skill change their digest.

## [0.20.1] - 2026-10-04

### Changed

- Republished: 0.20.0 was accepted by npm but never served by the registry; 0.20.1 is the same code.
- **A client picks the transport per link, and the owner's WebRTC / Socket switch is gone.** Every client dials WebRTC first and lets ICE try a direct route, STUN and a TURN relay; only when all of those fail does it fall back to relaying frames through the server socket, and it says so. The runner serves both the same way: a socket-relay link (`runnerSocketOpen`) is attached like a data channel, now tagged with its transport.
- **A relayed link never carries a password or a secret value.** The runner password must never pass through the server, and a link relayed over the server socket is the server. On such a link the runner refuses, before any role or board check, every action whose payload carries one: the deploy secrets init, list, set, unset, set-file and unset-file calls, the sudo password for Initialize, the deploy-run authorization, the password change, and the credential-store unlock, set-password and clear-password calls; a gate or inbox answer only when it carries a password (a deny passes), and `setConfig` only when it carries a GitHub token. The result is `error` starting with `RELAY_REFUSES_SECRETS:` plus `code: "RELAY_REFUSES_SECRETS"`. Jobs, terminals, reads, the gate state, locking and encrypted secret updates (`secret set` from a laptop, which arrives as ciphertext) stay open on the relay.

**No client action changed shape.** Old clients keep working, including the ones that still send `setConnectionMode` (the server no longer has it; the switch they would call it from is gone). New clients on a relayed link show a notice in place of the password or value field; an old client on a relayed link sees the refusal as the error text.

## [0.19.0] - 2026-10-03

### Added

- **Runner jobs run only from one address per account, and a new address asks for your authenticator code.** The server pins the address your job calls come from. From anywhere else, `job`, `cancel`, `secret set` and `audit` stop and ask for the 6-digit code from the Factiii app; a correct code moves the pin to the address that asked, and every device on the account is told. The code is typed by a person: an agent or a CI step with no terminal exits 3 and names `factiii-runner verify-ip`, the new command that confirms an address on its own. Two-factor authentication must be on for the account, or the server refuses job calls outright.

## [0.18.1] - 2026-10-03

### Fixed

- **0.18.0 never became installable, and this version replaces it.** npm held 0.18.0 in its publish-time processing (the same hold that took 0.17.0), so the registry kept serving 0.17.1 and the update banner never offered it. This version has the same contents: everything listed under 0.18.0 below arrives with 0.18.1.

## [0.18.0] - 2026-10-03

### Added

- **Named jobs, and a laptop CLI to call them.** A board member no longer needs the deploy secrets: they call a named job (`factiii-runner job <name> --space <slug>`) and the runner resolves the name against the board's `jobs.json` on the default branch and runs that command with its own keys. The runner never runs a free command for a member. `factiii-runner login` signs the laptop in with a device token you approve on the web; `job` streams the log and exits with the job's own code (77 = an approver declined, 3 = the job did not start); `cancel` stops one; `secret set` encrypts a new value to the runner before it leaves the laptop; `audit` reads the log.
- **Approval with an unlock window.** A secret-bearing step prompts the password holders and names who asked. Whoever approves can open a window (default 2 hours) during which later jobs run without a prompt. The window lives in runner memory only.
- **A hash-chained audit log** (`~/.factiii-runner/<space>/audit.jsonl`): every job, approval, denial, secret change and failed password lands there with who did it and how. Names only, never a value. Each line carries the hash of the one before it, so an edited or deleted line breaks the chain, and Runner Settings shows the check.
- **Two owner switches replace the single Shared flag.** "Allow API access" gives board members jobs, the secrets gate and encrypted secret updates; "Share terminals" gives terminals, card AI, the simulator and file writes. Both off leaves members read-only. Turning "Share terminals" on asks for a typed confirmation. The runner self-update stays owner-only.
- **`FACTIII_RUNNER_DIR`** moves all runner state (config, spaces, secrets, npm CLIs, the rendered plugin) and gives the at-rest key its own Keychain account, so a second runner can share a Mac with the real one.

### Fixed

- A fresh runner no longer starts with "Share terminals" on: an unpaired runner dir reads as new and writes no upgrade mapping.
- A wrong password typed in Runner Settings is audited and counts toward the guess limit for file-secret writes and the password change, not only for the gate.
- Password guesses are throttled.

**The web app from this release calls the runner with job, audit and secret-inbox messages.** A runner older than 0.18.0 answers them with "Unknown board-agent action" — approve the update banner and it resolves.

## [0.17.1] - 2026-10-02

### Fixed

- **0.17.0 never became installable, and this version replaces it.** npm held 0.17.0 in its publish-time scan, so the update banner never offered it. This version has the same contents: everything listed under 0.17.0 below arrives with 0.17.1, and the keyboard input described there needs 0.17.1.

## [0.17.0] - 2026-10-02

### Added

- **Type into the simulator with your own keyboard.** The text box under the simulator is gone. Click the simulator's screen in the session window and type: every key goes to the device as you press it, so Backspace, the arrow keys, a held key and Ctrl or Alt shortcuts behave as they do in Simulator.app. Pasting types your clipboard into the device. On a phone, a keyboard button under the simulator raises the phone's keyboard and sends each key as you press it. Cmd shortcuts stay with your browser.

  **Keyboard input needs runner 0.17.0.** An older runner does not understand a key press and drops it without an error, so typing appears to do nothing — approve the update banner and it resolves. Pasting, and the new app switcher button next to Home, work on older runners too.

## [0.16.0] - 2026-10-01

### Added

- **Reach your runner on a network that blocks WebRTC.** A runner's owner can now switch it between WebRTC and Socket in the runner selector. WebRTC stays the default: your devices connect straight to the runner, encrypted end to end. Socket sends the session through Factiii's server instead, so it works on networks where WebRTC cannot connect. Know what you trade for that: the server can then read what passes through, including terminal output and any tokens you enter, the connection is slower, and the iOS simulator panel has no video.

  **Socket mode needs runner 0.16.0.** An older runner switched to Socket does not answer, so its sessions do not connect — approve the update banner first, or switch the runner back to WebRTC.

## [0.15.0] - 2026-09-08

### Added

- **A live iOS simulator beside your terminal.** A Mac with a booted iOS simulator can now show it in the session window, under the scratchpad: the screen arrives as video, and tapping, dragging, typing, the hardware buttons and Face ID all reach the device. It rides the connection your session already holds, so nothing is exposed to the network and no third-party tool is involved. The two small helpers that capture the screen and carry the input are built on your own machine the first time you open the panel — the frameworks they use move between Xcode versions, so a prebuilt binary would be wrong on half of them. Needs macOS with Xcode; anywhere else the panel simply lists no devices.

  **This feature needs runner 0.15.0.** A board on the new web app talking to an older runner reports `Unknown board-agent action: simulatorList` when the panel opens — approve the update banner and it resolves.

## [0.14.1] - 2026-09-05

### Fixed

- **Connecting a repository to a space that is already running now clones it.** If you created a space and only added its repository afterwards, the space reported itself ready without ever cloning anything, and every card and terminal you started failed on a missing repo directory. Nothing re-checked, so the space stayed broken until it was recreated. Connecting a repository, rotating its token or changing its base branch now provisions the clone on the next use. Pointing a space at a different repository still rebuilds it from scratch, because the old clone and its worktrees belong to the old project.
- **The branch picker shows branches pushed since the space was set up.** It listed whatever the clone happened to know about, which could be hours stale.

## [0.14.0] - 2026-09-02

### Added

- **Every stored secret can say what it is for.** Runner Settings > Secrets listed key names and nothing else, so a store with a dozen entries told you what it held but never why any of it was there. Each key now carries a title and a description you can edit, and a key imported from a vault arrives already described. Descriptions are stored beside the names, never with the values, so reading them never unlocks anything.
- **You can change the password on your secrets, and replace the key behind it.** Neither was possible before: a password you no longer trusted meant re-pairing the machine, and the key itself could not be replaced at all. Changing the password leaves every stored value untouched; replacing the key re-encrypts them to the new one. An interrupted rotation leaves the old key working rather than a half-written one.
- **You are told when a terminal stops, not only when a card pipeline finishes.** A terminal that finished its work, or that is waiting on your approval, now raises the same notification a finished card does.

### Fixed

- **OneDrive sync sets up on machines with more than one Node installed.** The index compiles a native database driver, and it was picking up whichever Node came first on the PATH — usually Homebrew's — instead of the one running the runner. On a machine with a newer Homebrew Node the build failed with a wall of unrelated errors. It now always compiles with the runner's own Node.
- **OneDrive sync failures are no longer invisible.** They were console lines on your own machine that nobody would ever read. They now reach the same error list as everything else, filed under your account, with tokens, e-mail addresses, document names and home directories stripped out before anything leaves the machine.
- **The Resume button goes away once its draft branch does.** A deploy draft that had been merged or deleted still offered Resume, and pressing it failed with raw git output. It now says the branch is gone and retires the button.
- **Card previews are served over HTTPS and work end to end.** The preview's web and API halves are two different hostnames, which broke sign-in silently: the session cookie set on one was never sent to the other, and every authenticated call came back unauthorized while the page still looked signed in.

## [0.13.1] - 2026-09-01

### Fixed

- **The scratchpad updates on its own again.** It was watching a folder that did not exist yet the first time you opened a board, gave up on the spot, and never tried again — so everything an agent drew after that only appeared if you pressed refresh. It now waits for the folder and reconnects on its own.
- **File watching survives a sleep or a busy machine.** The same watcher backs the file tree beside your terminal. If the system dropped the watch — waking from sleep, a disk remounting, too many watches open at once — it stayed dropped until the runner restarted. It now reconnects and re-reads what changed while it was out.

## [0.13.0] - 2026-09-01

### Added

- **Agents can show you things now, not only print them.** Anything an agent saves to its scratchpad — a screenshot, a chart, a recorded run, a link, a note — turns up in a panel beside the terminal on the board instead of scrolling past as text. The file type decides how it is shown, so an agent just names the file. Every item can be saved to your machine, including recordings too large to preview.
- **One scratchpad per board, not per terminal.** Every session on the board writes to and reads the same one, so something an agent drew yesterday is still there today, in a different terminal.

## [0.12.2] - 2026-08-29

### Fixed

- **The runner starts on Node 25 and newer.** It used to refuse outright, so a machine on a current Node had no runner at all — and if an update arrived while you were on one, the runner stopped and then restarted in a loop until someone noticed. Only OneDrive search ever needed an older Node; cards, terminals, deploys and secrets all work regardless, and now they keep working.
- **OneDrive search finds a Node it can use.** If your machine has a supported one installed through nvm or Homebrew, the index quietly runs on it. If it has none, the runner says so and tells you how to install one, instead of failing later with a build error nobody can read. Point `FACTIII_INDEX_NODE` at a specific one to override it.
- **Changing your Node version no longer breaks OneDrive search.** The index remembers which version it was built against and rebuilds itself when that changes, rather than refusing to load.
- **An update can no longer leave you without a runner.** The runner now checks that the version it is about to install can actually run on your machine before installing it, and stays on the working version if it cannot. The update is approved from a phone or a browser, which cannot see what your machine is running — so the machine checks for you.

## [0.12.1] - 2026-08-29

### Fixed

- **Your terminals keep reaching your secrets after the runner updates.** A terminal you left open stopped being recognised the moment the runner restarted, so `factiii-secrets` refused it until you restarted that tab by hand. Open terminals now stay recognised across a restart.
- **A terminal opened just after the runner starts can search your OneDrive.** The file index takes a few seconds to come up, and a terminal opened before then never received the key it needed - so OneDrive search failed in that tab for as long as it stayed open.
- **The "refresh your terminals" prompt stops coming back.** It reappeared in every new terminal window even right after you had answered it, because the check behind it was reacting to values that moved on their own rather than to anything an update had changed. Refreshing is now remembered too, not only "skip for this version".
- **Tabs no longer carry an "older setup" dot.** It was up on every tab all the time, so it told you nothing. The refresh prompt is where this gets raised, and it can say how many tabs will restart and what is running in them.

## [0.12.0] - 2026-08-29

### Added

- **Restart a terminal without losing it.** A tab now has a restart button that stops everything running inside it and hands you a fresh shell, while the tab keeps its place and its number. Previously the only way to clear a wedged terminal was to close it and open a new one, which renumbered the rest.
- **Your terminals say when an update has left them behind.** Some settings only reach a terminal when it starts, so one you left open can be running the setup from before you updated. The board now notices, marks those tabs, and offers to refresh them - telling you first how many will restart and how many have something running. You can skip it for now, or skip it until something actually changes again.
- **Tabs come back after a reboot.** Restarting the machine used to lose the whole tab layout. Tabs and their working directories now return; what was running inside them does not, by design.
- **Tabs are labelled by what they are doing.** A tab running an agent shows the task it is on rather than a number, and you can drag tabs to reorder them.
- **Start a card on Claude or Codex.** The AI icon on a card asks which one, and the session opens in a terminal on that card with the CLI already running. A CLI the runner is not signed in to is shown, and disabled, rather than hidden.

### Changed

- **Each board keeps its own credentials.** A board's GitHub token and OneDrive connection now live with that board instead of in one shared file, so a board you remove takes its credentials with it. Your existing boards move across automatically the first time this version starts. Boards no longer inherit from whichever board you set up first - a new board asks for its own token.
- **A stray `exit` no longer closes the tab.** The tab stays, showing that the shell ended, and restarting brings it back.
- **Reboot support ships with the runner.** The pieces that restore your tabs are now included in the package rather than downloaded from GitHub the first time a board starts, so a machine with no network, or behind a proxy, sets up the same as any other.

### Fixed

- **Disconnecting a source stays disconnected.** Clearing a repo or a OneDrive connection could come back after a restart, because a cleared field fell back to the value it was meant to replace.
- **Ending a session no longer leaves its agent running.** Dismissing a card cleaned up its workspace but left the shell and the CLI inside it alive, invisible to the board. On one machine that had built up fifteen abandoned sessions, eight of them live agents, the oldest a week old. Every way of ending a session now stops what it started.
- **Migrating repo skills survives a second click.** Clicking migrate again while the first proposal was still waiting to be merged failed instead of telling you the branch was already there.
- **Credential files are never removed unless they were actually read.** If this machine's keychain entry had been replaced, or its settings had been copied from another machine, the move to per-board storage could delete the old files without having been able to read them - losing the only copy of those tokens. It now stops and leaves everything in place instead.

### Note

- This release adds board features that need a runner on 0.12.0 or later. If a board reports an unknown action, update the runner.

## [0.11.3] - 2026-08-28

### Fixed

- **A too-new Node now says so instead of failing cryptically.** The bundled OneDrive index compiles a native database driver that has no build for Node 25 or later. On such a machine the runner used to die deep inside a OneDrive call with a wall of compiler output that named nothing you could act on. It now checks at startup, refuses to run, and tells you to switch to Node 24.11.1. `doctor` and `status` still run on a too-new machine, and flag the version, so the problem stays diagnosable.

## [0.11.2] - 2026-08-26

### Added

- **Commands that need a secret now work anywhere on the board, not just during a deploy.** A terminal or card session can run one, and the password prompt opens over whatever you have on screen - on the web app or on your phone - instead of only inside the Deploy modal. It names which session is asking, the exact command, and the keys that command will receive.
- **Every request is attributed before you are ever asked.** The runner hands each session it starts its own token and refuses anything that arrives without one, so nothing else on the machine can put a password prompt in front of you.

### Changed

- **A command receives only the keys it names.** `factiii-secrets run --key NAME -- <command>` injects exactly those and nothing else in your store; previously every authorized command received the whole store, including keys your deploy skill never declared. `factiii-secrets list` now also reports which keys the store actually holds and which your skill declares.
- **BREAKING - deploy skills must name their keys.** A skill written before this calls `factiii-secrets run --` with no keys, which now receives no secrets and will fail. Regenerate or revise your deploy skill so each step names the keys it reads, and merge it, before your next release.

### Fixed

- **An updated runner no longer keeps serving the old helper.** After updating and restarting, a board that reattached its workspace kept the previous `factiii-secrets` for the life of the space, so it would have spoken the wrong protocol to the new runner and every secret-bearing command would have failed.

## [0.11.1] - 2026-08-26

### Added

- **Pick the branch a deploy ships, before it starts.** The Deploy modal now lists what your repo has on origin - each branch with how many commits it carries that the default branch does not, what its last commit was and when - and the run ships the one you pick. Previously the deploy had to stop mid-flight and ask, and the modal claimed it was shipping the default branch whatever you answered. Picking nothing keeps the old behaviour and the run asks. This needs a board on the matching web release; a runner older than 0.11.1 shows the picker as unavailable and the run falls back to asking.

### Fixed

- **A long release step is no longer killed for taking its time.** Any command you authorize was cut off at 45 minutes of wall clock, which is less than two mobile builds or a signed desktop release take - so those steps died mid-build every time. A command that keeps producing output now keeps running; one that goes completely silent for 45 minutes is still stopped, and six hours is the hard ceiling.

## [0.11.0] - 2026-08-25

### Fixed

- **The board's own tools work again.** Moving the board connection into the plugin also stopped anything setting the token it authenticates with, so every session sent an empty one and the board turned it away. It has been broken since 0.10.2. Sessions already running keep the old environment until they restart.
- **Plugin updates actually reach Claude and Codex.** Both CLIs load a *copy* of the plugin, filed under its version — and that version had never changed, so a runner upgrade that added a skill or a helper wrote new files somewhere nothing reads. The plugin now carries the runner's own version, and the runner asks each CLI to update it.

### Changed

- **Deploy runs on the agent you pick, with the model you configured.** The Deploy modal now has an Agent picker when both Claude Code and Codex are signed in on the machine, defaulting to the space's setting; a live run reports which one it is actually using. The deploy sessions also no longer pin a Claude model — they use whatever your CLI is configured for, like every other session.
- **Deploy skills use a command for secrets instead of a protocol.** A step that needs a stored secret is now written `factiii-secrets run -- <command>`: it blocks, you authorize it on the board exactly as before, and it returns the command's own output and exit code. Previously the agent had to end its turn with a marker the harness caught, which it had to be taught in every prompt and which broke `&&` and `set -e`. The command and the skill describing it ship in the `factiii` plugin, so the deploy-skill creator learns the secrets model from the machine rather than from you describing it. Skills written against the old marker keep working.

## [0.10.2] - 2026-08-24

### Added

- **The board's status dot now shows what the agent is actually doing.** A session was either "alive" or nothing, so a terminal sitting idle looked identical to one working. The runner installs a small plugin into Claude and Codex whose hooks report each turn, and the dot follows it: working, idle, or waiting on you for a permission prompt. Nothing changes for a session without the plugin — the dot keeps its old behaviour.
- **A skill for sharing a local port.** Sessions can hand a port running in the workspace a public HTTPS URL without being told how.

### Fixed

- **The task manager sees processes that left their terminal.** A dev server that detached from the pane it was started in disappeared from the list, so it could not be inspected or stopped from the board — it is found by the pane it came from instead.

### Note

- Installing this version adds the `factiii` plugin to Claude and Codex on the machine, at user scope. Its hooks run on every CLI session there and do nothing outside a factiii workspace.

## [0.10.1] - 2026-08-22

### Fixed

- **Dropping a screenshot on a terminal works again.** A dropped image was passed to the shell as one enormous command line, so anything past about a megabyte — which most retina screenshots exceed — failed outright, and the error you saw was the wrong one. Images now stream to the runner in pieces and are written to a single file on disk, up to 10 MB. Writing a file from the board had the same size limit and is fixed with it.
- **A command that fails to start now reports why.** When a login shell could not be spawned at all, the runner replaced the real reason with an unrelated internal error, leaving nothing to act on.

### Note

- The board sends dropped images in pieces as of this release. An older runner treats each piece as a whole image and the drop fails — update from the board's runner banner.

## [0.10.0] - 2026-08-21

### Added

- **Stage files before you commit them.** The source-control panel showed your changes as one flat list, with no way to say which of them a commit should include. It now separates what is staged from what is not, and each row can be moved in or out of the staging area from the board.
- **Read the commits already made in a session.** Recent history sits under the changes, and clicking a commit loads its patch.
- **See what a session is running, and stop it.** A new task manager lists every process a session started — what it is, its CPU and memory, how long it has been up, which ports it listens on and how many connections it is serving. Anything that has wandered off can be stopped from the board instead of hunting for it in a terminal.
- **Ports opened from a terminal now show up.** The panel only knew about ports forwarded from the board, so a tunnel the agent or your own shell opened was invisible, and a runner restart forgot ports that were still public. What is actually running on disk is read instead, so every live tunnel is listed and a dead one stops being.
- **Agents know they can share a port.** `factiii-expose` has been available to them all along and went unused because nothing told them it existed. A `share-a-port` skill is now installed alongside it, so the knowledge arrives with the capability.

### Note

- The board needs this version for the panels above. An older runner answers `Unknown board-agent action` and the panels stay empty — update from the board's runner banner.

## [0.9.8] - 2026-08-19

### Fixed

- **A phone can reach your runner again.** Connecting from the app sat on a spinner and gave up after 45 seconds, on every network — your own Wi-Fi included. The runner described each of its network addresses in a way the app's release build would not accept, so it discarded every one of them and had nothing left to connect to. The runner now describes them in a form every version of the app accepts. The app also stopped discarding them, so this connects whichever side updates first.
- **A runner behind a restrictive network is reachable more often.** The runner could only use relay servers it can reach over UDP, but it accepted whichever ones it was offered, so it regularly ended up holding two it could not use and none it could. It now keeps only the ones it can actually connect through.

## [0.9.7] - 2026-08-18

### Fixed

- **Runners answer again.** 0.9.6 could not open any connection at all, on any network: preparing the relay details raised an error before the runner replied, so every attempt waited out its timeout and gave up. Preparing them can no longer stop a reply — if the relay details are ever unusable the runner answers anyway and connects directly.

## [0.9.6] - 2026-08-18

### Fixed

- **A runner is reachable from a phone on mobile data, not only from your own network.** Connecting from anywhere else timed out with a spinner that never resolved and nothing written down anywhere. Both machines sit behind routers that hand out a different address for every destination they talk to, so each side learned an address the other could not actually send to. The runner now accepts a relay from the server and connects through it whenever a direct route does not exist, and keeps connecting directly whenever one does.

## [0.9.5] - 2026-08-18

Superseded by 0.9.6 — the relay was accepted but never used, so connecting from
another network still timed out.

## [0.9.4] - 2026-08-17

### Added

- **Everything the runner is doing now shows up in Running jobs.** Until now the list only knew about cards, so Ask AI, deploys, space setup, OneDrive indexing and sign-ins ran invisibly — a deploy could sit waiting on an answer for an hour with nothing on screen to say so. The runner now reports all of them, including when one needs you and when a runner is updating itself. A job that is actually working spins; one that is waiting or has stopped sits still.
- Whatever is already running is sent to a device the moment it connects, so opening the app mid-deploy shows the deploy instead of an empty list.

## [0.9.3] - 2026-08-17

### Fixed

- **Terminals open again.** Opening a terminal could fail outright once a board was watching a repository for outside changes, and the editor could throw instead of loading. Watching a project of any real size used up every file handle the process was allowed, so everything that needed one afterwards failed. A whole project is now watched with a single handle, however large the repository is.
- **A deploy no longer floods a card with changes.** Cards without their own repository were watching the folder deploy checks out and cleans up, so a deploy looked like thousands of edits arriving at once.
- **A board could refuse to start on a machine that had everything it needed.** The runner looks for its tools the way a fresh login shell would, and a login shell never reads `.zshrc` — so the Claude and Codex CLIs, which their own installers put in `~/.local/bin` and put on your PATH from `.zshrc`, were invisible. The runner decided they were missing, tried to install them again through npm, and npm refused because its default install location belongs to root: `Couldn't initialize the environment — npm error code EACCES`. The runner now also looks in `~/.local/bin`, so an installed CLI is found instead of reinstalled.
- **npm installs no longer need root.** Anything the runner installs through npm now goes under `~/.factiii-runner/npm`, which you own, instead of the system-wide location that only root can write to. The failure above cannot happen on any machine now, whichever way Node was installed.
- The runner also looks in whatever install location npm itself is configured with. Pointing npm somewhere you own (`prefix` in `.npmrc`) is the common way to avoid needing root, and on those machines that is exactly where the CLIs are — but the line that puts it on your PATH usually lives in `.zshrc`, out of the runner's sight. Such a machine could start a board fine and then fail mid-job with "claude: command not found".
- An environment failure now names the PATH it searched, so "not installed" and "installed where I can't see it" are told apart from the message alone.

### Added

- `factiii-runner doctor` prints where each host tool actually resolves, the npm install location, and the PATH — the first command to run when a board won't initialize.

## [0.9.0] - 2026-08-11

### Added

- **Your OneDrive, indexed for the AI — and you choose which folders.** Connect OneDrive to a board and pick the folders it should know about. Each one is indexed for semantic search and stays current on its own from then on, so the AI can find a file by what it says rather than what it's called. Nothing outside your picks is ever read. Pick a parent folder and it takes over the ones you'd already picked underneath it, so the list stays one row per area of your drive. Stop indexing a folder and everything indexed from it is deleted.
- **An optional password on your connection tokens.** Runner Settings → Connections can now put a password of yours in front of the stored GitHub, OneDrive and AI-provider credentials, on top of the machine keychain — both halves are needed to open them, so a stolen machine isn't enough on its own. Also available as `factiii-runner password`. The trade-off is explicit: a runner with a password comes up **locked** after every restart and does no work until you unlock it, from the app or by typing it at the terminal. Adding, changing or removing the password re-wraps one key file and rewrites no credentials.
- **AI provider sign-ins are encrypted between sessions.** The Claude/Codex OAuth files have to be readable while a container is running, so they are now sealed the rest of the time: unsealed when a board's container starts, re-encrypted when the board goes idle, when you lock the runner, and on shutdown. A crashed session's leftovers get swept up on the next start.
- `factiii-runner status` reports how credentials are protected, and names the missing piece when they can't be.

### Changed

- **No more plaintext fallback.** A machine with no usable keyring used to store your tokens unencrypted and carry on. It now stores nothing at all: `setup` stops before pairing, and a running daemon still connects — so the app can reach it — but every credential read and write fails with the name of the missing tool and the exact command to install it. Nothing that was already encrypted is affected.

### Fixed

- A keychain read that failed for any reason other than "no such item" (a locked keychain, a denied access prompt, the wrong `$HOME`) would mint a fresh key and overwrite the existing one, leaving every already-encrypted file undecryptable. Only a genuine miss creates a key now; anything else reports the problem and leaves your key alone.
- The Connections badge for an AI provider sign-in never lit up: it checked a config field that had been removed, which the runner's type-check would have caught had the package been wired into `pnpm check-types`. Both fixed.
- The OneDrive index never started on a runner installed from source (`npm link`): it looked for its bundled service in one place that only exists in the published package. It now falls back to the in-repo build, as the desktop app already did.
- The index service wrote its diagnostics nowhere, so a failed pass left nothing to read. It now appends to `index.log` beside the index data.

## [0.8.0] - 2026-07-29

### Added

- **Connect GitHub from the board, without pasting a token.** The board's Connect GitHub button now starts a device-code sign-in on the runner: GitHub shows you a short code, you approve it at github.com, and the runner stores the resulting token where a hand-pasted PAT used to go — so cloning and pushing work unchanged. The token is obtained and held on the runner machine; it is never sent to or stored by the Factiii server.

### Fixed

- Runners older than this rejected the board's Connect GitHub button with "Unknown board-agent action: githubStartDeviceCode", because the web app shipped the button before any runner build carried the handler. Update to 0.8.0 to use it.

## [0.7.0] - 2026-07-10

### Added

- **Deploy your project from the board.** The board's new Deploy entry runs your repo's own deploy process on the runner. The first time in, a deploy skill creator asks you to describe how you ship, reads through the whole repo, and writes a deploy runbook to a branch, along with the exact variables it needs and a script that proves the machine is ready to run it. Merging that branch is the approval that arms the button. From then on, Deploy shows the environment checklist and executes the runbook, with every command authorized by the harness and journaled so a failed push can be captured and rolled back.
- **A secrets store on your runner.** Deploy secrets live on the machine you control, encrypted (SOPS) under a single age key protected by your password. Each unlock covers one operation and nothing is cached. Secret values never cross the wire, never show in the app, and never enter the model's context: the app only ever sees key names and whether they're set.
- **One-click Claude sign-in.** Instead of pasting an OAuth token into the runner config, sign in from the board: the runner drives the Claude CLI's own login flow and keeps the resulting credentials per board, so terminals and background AI runs share the same sign-in.
- **Card merging runs on your runner.** Merging cards on a board is now powered by the runner: a model combines the selected cards into one, and each source card's completed session work is reconciled into a fresh session on the merged card, so nothing already done is lost.

### Changed

- **More tools in session containers.** Sessions now ship with the AWS CLI, jq, and the Vercel and Cloudflare (wrangler) CLIs out of the box.

### Fixed

- Hardened the run protocol between the app and the runner, and fixed session credential handling.

## [0.6.0] - 2026-06-30

### Added

- **Manage idle containers from the jobs panel.** The runner now reports every factiii container it holds — running and stopped — so the app's jobs panel can show idle VMs/dockers left from past sessions and let you delete them to reclaim the machine. Listing and deletion are scope-checked: a shared member only ever sees and removes containers for boards the runner is shared to them for; everything else stays private to the owner.

### Changed

- **Containers are now named by stable board id instead of slug.** Board slugs can change; ids don't, so container names (`factiii-…-card-<spaceId>-…` / `…-util-<spaceId>-…`) stay stable across renames. Existing util containers are migrated to the new name on the next session. (Older stopped card containers without an id segment can't be re-attributed and may linger as orphans — remove them once from the jobs panel.)

## [0.5.0] - 2026-06-29

### Added

- **Share a runner with a board.** A runner's owner can now let other members of a board use it. Shared members run Board AI on the runner and see that board's jobs; every other board on the same machine stays private unless shared there too. The runner enforces this per connection — a shared member only ever receives and controls the boards they're granted, including terminals.

## [0.4.0] - 2026-06-29

### Added

- **Update your runner from the board.** The runner now reports its version to the app, and when a newer release is on npm the board shows an "Update available" banner. One click approves it: the runner installs the latest version and restarts itself — no SSH or terminal needed. It only updates when you approve, and never while a session is mid-run. (Runners on older versions need a one-time `npm i -g @factiii/runner` to pick up this feature.)

## [0.3.0] - 2026-06-29

### Changed

- **One runner config, shared across boards.** The per-board `space-<slug>.json` files are replaced by a single `runner-config.json` holding a shared `default` config plus per-board overrides. New boards inherit the default — set it once and reuse it across boards — and a board only persists the fields that actually differ (e.g. a different repo and GitHub token when it points at another git). Editing the default propagates to every board that inherits it; clearing an override field re-inherits the default. Legacy per-board files are migrated automatically on first read, so no manual steps are needed.

## [0.2.1] - 2026-06-27

### Fixed

- **Ask AI no longer fails to start on some spaces.** On OneDrive-backed spaces (and any case where the workspace folder hadn't been created yet) Ask AI could error out before responding. It now ensures the working directory exists first, and surfaces the underlying container error clearly instead of a generic exit code.

## [0.2.0] - 2026-06-13

### Added

- **Run sessions straight out of your OneDrive.** A connected Microsoft OneDrive account can now be mounted as a session's workspace, so everything the session does is saved to your own cloud automatically, an alternative to keeping your work in a git repo. Files created or deleted on either side stay in sync.

## [0.1.0] - 2026-06-02

### Added

- **Host full terminal sessions, not just AI tasks.** Your runner can now power complete terminal sessions, with a built-in code editor and file browser, on top of the existing AI coding pipeline. Use your own machine's power and storage to do real work from the Factiii web and mobile apps.
- **Reach apps running on your runner.** When a session starts a web app or dev server, its ports are forwarded back to you, so you can open and preview it from the Factiii client wherever you are.
- **Choose the tools for each session.** Sessions can be set up with the specific languages and developer tools they need, picked from the Factiii app when the session starts.

### Changed

- **A much bigger toolbox, and faster sessions.** Runners can now provide a far wider range of programming languages and developer tools out of the box. Tools and downloads are cached between sessions, so after the first run new sessions start up noticeably faster.
- **Run several sessions side by side.** Each session is now isolated and tracked on its own, so you can have multiple running at once without them interfering, and one finishing doesn't disturb the others. Sessions are grouped by runner in the app so it's clear where each one is running.

### Fixed

- Stability and reliability fixes for the daemon and its pairing flow.

## [0.0.1] - 2026-04-29

Initial release.

### Added

- **Run Factiii's AI coding agents on your own machine.** A headless daemon you install on a workstation, dev box, or VM you control. The Factiii web and mobile apps connect to it and offload AI coding work to your hardware.
- **Simple command-line setup.** `factiii-runner setup` takes you from zero to running: it checks that Docker is available, prepares the environment it needs, and walks you through pairing with your Factiii account in the browser.
- **Everyday commands.** `connect` to pair with a different account, `start` to run the daemon, and `status` to see your current configuration.
- **Secure pairing.** Link the runner to your account through a browser approval flow.
