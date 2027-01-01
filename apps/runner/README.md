# @factiii/runner

Run Claude Code, Codex or Grok Build on a computer you own, and steer it from the [Factiii](https://factiii.com) web, desktop and phone apps.

The runner is a background program for a Mac, a Linux box or a VM that stays on. You pair it with your Factiii account, and your apps connect to it to open terminals, start AI sessions and run jobs. The work happens on that machine, so an agent can use whatever the machine has: your repositories, simulators, native builds, local AI models.

**Platforms:** macOS is supported. Linux and Windows (through WSL2) are in beta: same version, tested less often.

It gives remote shell access to the computer it runs on. Read [Security](#security) before you install it.

## Requirements

- Node 20 to 24 (the install script brings its own if you have none)
- A Factiii account
- Outbound internet access
- A keychain the runner can use: macOS Keychain, or `secret-tool` (libsecret) with an unlocked keyring on Linux
- Your own sign-in for each AI you use (Claude, Codex or Grok)

Pairing needs nothing else. Other tools, such as git, tmux or Xcode, are needed only by the [parts](#parts) that use them.

## Install

```bash
curl -fsSL https://factiii.com/runner.sh | sh
```

The script installs the newest [GitHub Release](https://github.com/factiii/runner/releases/latest), then runs `factiii-runner setup`. It refuses a release whose SHA-256 checksum or Ed25519 signature (by Factiii's release key) does not check out. Run it again at any time to update.

Or from npm:

```bash
npm install -g @factiii/runner
factiii-runner setup
```

Each version goes live on npm once its publisher approves it, so npm can be a little behind GitHub Releases.

On a Mac you can use [Factiii Desktop](https://factiii.com/download) instead. It carries its own runner and sets it up without a terminal.

## First run

`factiii-runner setup`:

1. Opens your browser to pair this machine with your account.
2. Lists the parts and what is already installed.
3. Offers the **ops user** (macOS and Linux, recommended). It keeps secrets away from AI sessions and needs your admin password once. See [Security](#security).
4. Offers to start the runner at login. The default is no.

If you said no to the last one, start it yourself and keep the process running:

```bash
factiii-runner start
```

Then open your runner in the Factiii app, add a board and connect a repository. To install the basic board tools (git, tmux, node and Claude Code) from the terminal, run `factiii-runner setup --tools`. Opening a board in the app installs them too.

If something does not work, run `factiii-runner doctor`.

## Parts

Setup installs only the connector: the pairing and the link to your devices. You add the rest, in the app (the runner's Status > Features) or with `factiii-runner parts add <part>`.

| Part | What it adds | Needs |
|---|---|---|
| `terminals` | Shells, and a clone of each board's repository | git, tmux, script |
| `claude` | Claude Code | node, the `claude` CLI |
| `codex` | OpenAI Codex | node, the `codex` CLI |
| `grok` | xAI Grok Build | the `grok` CLI |
| `secrets` | An encrypted store for deploy keys, used by jobs | sops, age |
| `simulator` | An iOS simulator you can watch and control (macOS) | Xcode, an iOS simulator |
| `local-ai` | AI models on this machine | Ollama |
| `local-ai-model` | A model picked to fit this machine | `local-ai` |
| `vault-storage` | Your files, kept on this machine | nothing else |
| `vault-search` | Search files by what they say (Apple silicon or Linux) | `vault-storage` |
| `vault-transcripts` | Search video and audio by what was said (Apple silicon or Linux) | `vault-storage` |

- `factiii-runner parts list` shows what is installed and about how much disk and memory each part uses.
- `parts add` installs only what needs no administrator. For the rest, including tmux and the AI CLIs, it prints what to do.
- `parts remove` uninstalls only what the runner installed, and never a tool another part still needs.

## Commands

Add `--help` to any command for its options.

**Set up and run**

| Command | What it does |
|---|---|
| `setup` | Pair this machine and choose the optional extras |
| `connect` | Pair again, for example with another account |
| `start` | Run the runner |
| `status` | Show the server, the runner's name and its boards |
| `doctor` | Check what this machine needs and offer fixes |
| `parts list`, `add`, `remove`, `start`, `stop`, `unload` | Manage parts |
| `parts clean` | List files the runner can make again; `--confirm` removes them |
| `service install`, `status`, `remove` | Start at login |
| `update status`, `update auto on`, `update auto off` | Automatic updates |

**Jobs and secrets, from any terminal**

| Command | What it does |
|---|---|
| `login`, `logout` | Sign this terminal in to your account, or out |
| `runners` | List the runners you may use on a board |
| `job [name]` | Call a job on a runner; `--list` shows the jobs |
| `cancel <callId>` | Cancel a job call |
| `secret set <KEY>` | Send an encrypted secret for approval |
| `verify-ip` | Confirm this terminal's address with your authenticator code |
| `audit` | Print a runner's audit log (owner only) |

**Back up, move, erase**

| Command | What it does |
|---|---|
| `backup export`, `backup restore` | One board's secrets, as an encrypted file |
| `migrate export`, `import`, `check` | Move the runner to another machine |
| `nuke` | Erase everything the runner holds and unpair it |

**Advanced**

| Command | What it does |
|---|---|
| `ops` | The ops user: secrets and jobs under their own system user |
| `devvm` | Run sessions in a virtual machine (macOS) |
| `ai-account`, `store`, `gatekeeper` | Run the runner and its AI in their own macOS user |
| `status-page` | Send heartbeats to a status page |
| `set-server <url>` | Change the server address, keeping the pairing |
| `mail-reset` | Set up secure chat's Vault mailbox again after a new phone |
| `password` | Remove the connection password a very old version may have set |

`doctor` asks before each fix, and prints anything that needs an administrator instead of running it. It exits 1 while something required is missing. With `--no-fix` or `--json` it only reports.

## Always on

```bash
factiii-runner service install
```

This starts the runner when you log in and restarts it after a crash. It is for your user only and needs no `sudo`. It can be turned on only from a terminal on the machine, never from the app.

| System | What it adds |
|---|---|
| macOS | LaunchAgent `~/Library/LaunchAgents/com.factiii.runner.plist` |
| Linux | systemd user service `~/.config/systemd/user/factiii-runner.service` |
| Windows | Scheduled task `FactiiiRunner` |

- Logs go to `~/.factiii-runner/logs/runner.log`. At 10 MB it moves to `runner.log.1`, and only those two are kept.
- If you move to another Node, run `service install` again.
- **After a restart, someone has to log in** before the runner can read its key. For an unattended machine you can turn on automatic login, but then anyone who can reach the machine gets a logged-in session, and macOS does not offer it with FileVault on. On Linux, `loginctl enable-linger` starts the service at boot, but the keyring still has to be unlocked.
- **Boards' secrets lock again** at every restart, until someone enters the board password in the app.
- A sleeping computer runs nothing. `doctor` prints the commands that keep it awake.

## Updates

The runner updates itself when nothing is running on it. It looks shortly after it starts, when Factiii announces a release, and once a day.

- It installs the signed GitHub Release, and refuses one whose checksum or signature does not check out. If npm has a newer version than GitHub, it installs that one from npm.
- It keeps a copy of the version it replaces. If the new one fails to start, the old one comes back and the failed version is not installed automatically again.
- `factiii-runner update auto off` turns this off. You can then update from the app or with the install script.
- The runner inside Factiii Desktop updates with the app.

What changed in each version: [CHANGELOG](https://github.com/factiii/runner/blob/main/apps/runner/CHANGELOG.md).

## Platforms

- **macOS:** supported.
- **Linux (beta):** everything but the simulator and the other macOS-only features. The libsecret keychain and the systemd service have not been verified on a real machine.
- **Windows (beta):** install the runner inside WSL2, where it is a Linux runner. Directly on Windows it can only pair and connect, because tmux has no Windows build. The DPAPI key storage and the scheduled task there have not been verified on a real machine.

## Security

Install the runner only on a computer you trust, and pair it only with an account you own. [DISCLOSURE](https://github.com/factiii/runner/blob/main/apps/runner/DISCLOSURE) lists everything it does that could look like malware, why, and how you control it.

**Who can use it.** You, and board members you give a level. None is the default. Jobs lets a member call jobs, and watch and control the simulator and browser panels. Shell is a real shell as the runner's user, so give it only to people you would trust with the machine. If you share files from the runner, members of that board can read those files, whatever their level.

**The link.** Your apps connect over WebRTC, which is encrypted. When no WebRTC route works, the link goes through Factiii's server, **which could read what it carries**, terminals included. The app shows when that is the case. Passwords, secret values, Vault files and sign-ins are refused on that link. Factiii's server also sets up each connection and says who is connecting, so a direct link protects against a server that reads, not against one that has been taken over.

**What is encrypted on disk.** The pairing token and GitHub connections, with AES-256-GCM under a key in your system's keychain. There is no plaintext fallback: without a usable keychain, setup stops. This protects a backup, a synced folder or a stolen disk. It does **not** protect against someone signed in as the runner's user, or against a compromised machine.

**What is not.** The Claude, Codex and Grok sign-ins are kept by those CLIs, as they store them. The runner does not encrypt them.

**Deploy secrets.** Each board has its own store, encrypted with sops and age under a board password that is never saved.

- A job or command gets only the secrets it names, and their values are removed from its output. Each use is written to an audit log.
- A password unlocks one use, or a period you pick, up to 12 hours. The key stays in memory for that time.
- You can let chosen jobs run with no password (off by default). Their secrets are in a separate store whose key is a file on this machine. Without the ops user, any session on the machine can read that file.
- **Without the ops user, secrets are not protected from sessions on the same machine.** An AI session, or a member with Shell, runs as the same user as the runner and can reach secrets while they are unlocked. The ops user moves the secrets and jobs to a separate system user that sessions cannot read.

**Your files.** The Vault is for you alone, and only local AI (Ollama) can read it. It is encrypted only after you set up a Vault key, and while it is unlocked, anyone in control of the runner's user can read it. [SECURITY.md](https://github.com/factiii/runner/blob/main/SECURITY.md) has the details and how to report a problem.

## Uninstall

```bash
factiii-runner nuke
```

This erases everything the runner holds, **secrets and Vault files included**, removes the login service, unpairs the runner and offers to remove the npm package. That includes its copies of your repositories, so push work you want to keep. Nothing can be recovered without a backup. If you set up the ops user, it prints what is left for an administrator to remove.

To remove only the program and keep its data in `~/.factiii-runner`:

```bash
factiii-runner service remove
npm uninstall -g @factiii/runner
```

Questions: support@factiii.com
