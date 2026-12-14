# Integrations

TLH includes managed integrations for project memory and ticketed workflows. Gnosis project memory and `tk` ticket support are required for standard architect/product workflows; Rush keeps that tooling available but handles small bounded tasks with direct edits instead of the default `tk` loop.

## Gnosis integration

[Gnosis](https://github.com/skorokithakis/gnosis) is a small `gn` CLI for recording project decisions, constraints, rejected alternatives, and lessons that are not obvious from code alone. On supported platforms (linux/darwin × x64/arm64), TLH installs it automatically because `tlh` works better when agents can consult and update repo-local project memory. The managed default is pinned in `scripts/tlh-gnosis.mjs` and `scripts/tlh-install.mjs`, while installer-owned `TLH_GNOSIS_VERSION` and `TLH_GNOSIS_REPO` overrides still let maintainers point at a different release or repository when needed. Each install/update records the managed version in `settings.tlh.gnosis.installedVersion` and reinstalls `<agent>/bin/gn` whenever the shipped (or `TLH_GNOSIS_VERSION`-overridden) version differs from that record, whether it is an upgrade or a downgrade, or when no record exists. TLH never modifies `gn` binaries on your `PATH` or from Homebrew; they are only used as a fallback if the managed install fails and they validate. Setting `TLH_SKIP_GNOSIS_INSTALL=1` skips Gnosis setup entirely. Inside `tlh` sessions the managed `<agent>/bin` directory is first on `PATH`, so the pinned `gn` is preferred. Installs and updates on unsupported platforms hard-fail unless a valid `gn` already exists.

When a valid Gnosis `gn` binary is present, TLH appends these instructions to the system prompt:

```text
At the start of any task, run `gn help plan` and follow its instructions.
After finishing a task, run `gn help review`.
```

Gnosis project data lives in repo-local `.gnosis` directories. Removing `~/.the-last-harness` removes only the managed `gn` binary under the isolated profile; it does not delete repo-local memory.

## Ticket integration

TLH requires the `tk` ticket CLI for architect and product workflows. Rush is the exception in day-to-day usage: it edits directly for small bounded work and does not start with the default ticket/developer/review loop, even though the managed `tk` command is still installed for the rest of TLH. Install and update place the pinned, SHA-256-verified managed copy at `~/.the-last-harness/agent/bin/tk`, point `settings.tlh.tickets.installPath` at it, and record the pin in `settings.tlh.tickets.installedSha256`. They reinstall it whenever the shipped pin differs from that record (upgrade or downgrade) or no record exists. If the managed install fails, TLH warns and falls back to a valid configured or `PATH` `tk`; it never modifies `PATH` or Homebrew copies. TLH does not install `tk` globally or through Homebrew, and it never writes normal `~/.pi/agent` config.

Inspect or reconfigure the command after install:

```sh
tlh tickets status
tlh tickets enable
```

Legacy `settings.tlh.tickets.enabled=false` values are re-enabled during install/update because ticket support is required. The wrapper includes the managed `<agent>/bin` directory on `PATH` for the wrapped upstream Pi process, so subagents and shells launched from inside TLH find the managed `tk` and `gn` first.

At TLH session start, TLH also scopes `tk` to one ticket store for that session by exporting `TICKETS_DIR` before the ticket UI or agent prompts run. TLH points `tk` at `<git-worktree-root>/.tickets` (outside Git, `<session-cwd>/.tickets`) and records that value in a `TLH_TICKETS_DIR_AUTO` provenance marker. When `TICKETS_DIR` is unset or equals the marker, TLH treats it as auto-scoped and re-scopes it to the session's own git root, so a value inherited from another worktree's session does not stick. A `TICKETS_DIR` without a matching marker is treated as an explicit choice and preserved (a stale marker is removed). To pin a store, export `TICKETS_DIR` without `TLH_TICKETS_DIR_AUTO` (unset the marker if it equals the value). This keeps architect sessions, child sessions, `/tickets`, and Bash-launched `tk` commands on the same repo-local ticket store without touching ancestor stores such as `~/Developer/.tickets`.

`/tickets` shows the workflow counts plus one ID/title detail line for a single in-progress ticket or an `In progress:` list for multiple tickets. TLH strips terminal control sequences from titles and falls back to the ticket ID when a title cannot be resolved or is empty after sanitization.

If TLH cannot validate a configured/existing `tk` and cannot install the managed copy, install or update fails with an actionable error instead of starting with an incomplete workflow. To recover, provide a valid `tk` command and run `tlh tickets enable --install-path /path/to/tk`, or rerun the installer/update once the managed download can succeed.

Removing `~/.the-last-harness` removes any managed `tk` copy. To remove only the managed `tk` binary while keeping the rest of the profile, delete `~/.the-last-harness/agent/bin/tk`; the next install/update will recreate it. Running `tlh tickets enable` without a managed reinstall clears the recorded SHA-256, so the next install/update refreshes the managed binary when the managed path is in use.

Managed installs download the pinned `wedow/ticket` source tarball (version pinned in `scripts/tlh-tickets.mjs`) and verify its SHA-256 before extracting the `ticket` script; inherited environment variables cannot override those installer-owned source pins. TLH also records the SHA-256 of the managed binary in `settings.tlh.tickets.installedSha256`. When a future TLH release bumps the pinned SHA, the next `tlh update` or installer rerun reinstalls the managed binary and refreshes the recorded value. A `tk` you deliberately choose with `tlh tickets enable --install-path /path/to/tk` is recorded as `tlh.tickets.installPathSource: "user"` and is kept across updates (the managed copy is not installed over it) as long as it still validates; if it stops validating, TLH warns and installs the managed copy. Other non-managed `installPath` values (auto-selected or from older releases) are migrated to the managed copy. Running `tlh tickets enable` without a path clears the user choice.

## Terminal activity bridge

If you already use a supported terminal integration such as Herdr or cmux, TLH reports an effective in-progress state that includes both the primary session and active async/background subagents. That means the integration may keep showing TLH as working even after the main prompt is ready for input, until those background jobs finish or clear.

Interactive TLH sessions set the terminal title to `tlh - <session name> - <cwd basename>` when the session has a name (set with `/name`), or `tlh - <cwd basename>` when unnamed. The title is reasserted on `session_info_changed`, so `/name` updates it immediately.

In Herdr, TLH keeps `agent: "pi"` on its activity/lifecycle reports for protocol ownership and publishes separate display metadata with `display_agent: "tlh"`. That metadata is retried by the existing activity heartbeat after a transient Herdr startup or server-restart failure; it does not require a Pi session reference. The metadata also carries the session name as a pane title (or clears it when unnamed). Herdr shows that metadata title on pane borders, taking priority over a manual pane label; tab labels are unaffected. The session name is exposed as the `pane` sidebar token.

Herdr's default sidebar does not show the pane title without explicit config. To add it:

```toml
[ui.sidebar.agents.rows_by_agent]
pi = [["state_icon", "machine", "workspace", "tab"], ["agent", "pane"]]
```

Alternatively, `terminal_title_stripped` is available as a sidebar token that reflects the full terminal title.

Blocking extension UI prompts are reported separately as `waitingForUser`; waiting alone is not active model/tool work or background work. cmux shows a `waiting` status, while Herdr receives its supported `blocked` state. Notification suppression likewise remains limited to active background subagents.

In addition to the Herdr and cmux bridges, TLH emits an **OSC 7501 Program Status** sequence on the active terminal during interactive sessions. The sequence carries five states — `working`, `blocked`, `done`, `idle`, and `error` — with `app=tlh`, and a `clear` record is sent when the session ends. `done` is emitted when a run settles normally; `idle` is emitted when no run has settled yet in this session, or when a run is cancelled, including cancellation during an automatic retry delay when Pi's native `agent_settled.aborted` metadata overrides the failed attempt [#748](https://github.com/diegopetrucci/the-last-harness/issues/748); `error` is emitted when a run settles after failing without a retry; `blocked` means a blocking extension UI prompt is open awaiting your input (`blocked` takes precedence over `working` while a prompt is open, and carries `kind=permission` for confirmation prompts or `kind=question` for other prompts). The emitter runs only when stdout is an interactive TTY; there is no feature-detection handshake, so unsupported terminals silently ignore the sequences. To opt out, set `TLH_PROGRAM_STATUS=0` in your environment.

The root record also carries an optional `msg` (base64, control characters replaced by a space, capped at 2048 UTF-8 bytes; `title` is capped at 192). While `working`, `msg` is `Compacting context` during compaction, otherwise the session name while a primary run is active, otherwise `N subagent(s) running` when only background subagents are active (counting agents, so a parallel job counts once per agent). `blocked` carries the prompt title, `done` the session name, and `error` the first line of the run error; `idle` has no `msg`. TLH never sends prompts, assistant output, or subagent task text.

Each active background subagent also gets a child record: `id=subagent/<runId>` with `state=working`, and `title` set to its agent names joined by `+`. It has no `app` or `msg`. Invalid id characters in the run id become `-`, the id segment is capped at 32 characters, and ids that are invalid or collide are skipped. A paused subagent still reports `working`, not `blocked`. TLH sends `clear` with the child id when the run is removed, and reports at most 32 children (the lowest sorted ids). Only the root TUI session emits records, and the global `clear` at shutdown also removes children.

TLH intentionally does not send `progress` or `kind=auth` (login is Pi-native, [#748](https://github.com/diegopetrucci/the-last-harness/issues/748)), does not use feature detection, and does not set a root `title`.

The `tlh` wrapper also sets `PI_PROGRAM_STATUS=0` by default because the pinned Pi runtime includes its own native OSC 7501 emitter. TLH keeps the root record so effective activity, including active background children, remains represented by one writer. You can explicitly set `PI_PROGRAM_STATUS=1` to enable Pi's native writer; that can create competing root records unless you deliberately pair it with `TLH_PROGRAM_STATUS=0` to transfer root ownership to Pi. The Herdr and cmux bridges remain active until those integrations consume OSC 7501 directly ([#747](https://github.com/diegopetrucci/the-last-harness/issues/747)).

Herdr only accepts native session references from its own official source and agent pairs, so a session reference reported by TLH is ignored. Instead, TLH reports `resume_argv` on its activity reports: the command `<wrapper> --session <session file>`, where `<wrapper>` is the `tlh` wrapper name. After a Herdr restore or reboot, the pane reopens in the saved directory and runs that command, so the same TLH session continues. This requires the `tlh` wrapper to be on the `PATH` of the login shell Herdr restores into. Only the command is restored; per-launch environment such as `PI_OFFLINE=1` is not. Exiting TLH on purpose does not relaunch it, because Herdr clears the reported command once the pane is back at its shell prompt. To opt out, set `[session] resume_agents_on_restore = false` in your Herdr config.

This bridge is session-scoped only. TLH does not install, enable, or reconfigure Herdr, cmux, or any other external integration for you, and it does not write persistent external config as part of this bridge. The separate installer-time Herdr.app program entry is documented in [Herdr.app integration](install.md#herdrapp-integration). If your terminal setup does not already support this status handoff, nothing new is installed.

### tmux passthrough

When `TMUX` is set, TLH wraps its OSC 7501 Program Status writes and the [notify extension](../extensions/notify/README.md)'s OSC 777 and OSC 99 terminal notifications in tmux passthrough so they reach the outer terminal. The terminal bell is not wrapped; tmux forwards bells itself according to its `bell-action` option.

This requires `set -g allow-passthrough all` in your tmux config. Use `all`, not `on`: with `on`, tmux only passes sequences from visible panes, so a TLH pane in a background window never reports `done` or `blocked`. Without the setting, tmux drops the sequences silently.

Limits:

- Several TLH panes share one outer-terminal status; the last writer wins.
- Nested tmux, and tmux inside screen, are not supported.

Termius on iOS reads OSC 7501 Program Status.

## Rex integration

When TLH runs in a Rex terminal (`REX_BLOCK` set), the primary agent's system prompt includes the output of `rex __internal session-start --agent pi --autostart=false`: the same session-start context Rex's SessionStart hook gives Claude Code and Codex (Rex reports Pi hooks as unsupported). It runs once per session and never starts a Rex server. If `rex` is unavailable or the command fails, TLH silently skips it. Subagents do not receive it. There is no opt-out setting.

The context follows Rex's session-naming default, so it asks the agent to name the Rex session. TLH does not bundle a Rex skill; `rex skill setup` installs it into `~/.agents/skills`, which TLH already reads.

### Program resume (OSC 7577)

Unless the resume bridge described below is active, the `tlh` wrapper removes `OSC7577_TOKEN` before launching anything, so terminals that implement OSC 7577 program resume, such as Rex, restore a TLH pane as a plain shell in its directory instead of a bare `pi` command that would bypass TLH. There is no other way to keep the token. See [#931](https://github.com/diegopetrucci/the-last-harness/issues/931).

Resume is on when `TLH_PROGRAM_RESUME=1`, or when `TLH_PROGRAM_RESUME` is unset or empty inside a herdr-core terminal (`HC_TERMINAL_ID` set), which includes Herdr.app panes. Any other value, such as `0`, turns it off everywhere. Outside herdr-core terminals the token is still dropped by default, so set `TLH_PROGRAM_RESUME=1` there to opt in. A plain interactive session then resumes as `<wrapper name> --session <uuid>` in the session's working directory, where `<wrapper name>` is the name of the `tlh` wrapper you launched. The bridge is active only when all of these hold; otherwise the token is dropped as above:

- The terminal provided a token, and stdin and stdout are a TTY.
- None of `TMUX`, `STY`, `ZELLIJ`, `HERDR_ENV` or `HERDR_PANE_ID` is set, so tmux, screen, zellij and the Herdr TUI are excluded.
- The arguments contain no subcommand (`install`, `remove`, `uninstall`, `update`, `list`, `config`, `mcp`, `auth`), print or RPC mode (`-p`, `--print`, `--mode`), `--export`, help or version flag, or `--list-models`, matched anywhere in the arguments (a bare `--` does not end the scan).
- The wrapper name uses only letters, digits, `.`, `_` and `-`, and starts with a letter or digit.

Only the exact shape `<wrapper name> --session <uuid>` resumes. A session started with restriction or resource flags (Pi's resume flags such as `--tools`, `-e`, `--no-extensions`, `--approve` or `--models`) or with a custom session dir is cleared instead, so the pane restores as a plain shell rather than a session with different capabilities.

- **Rex** needs a trust rule; see [Set up resume in Rex](#set-up-resume-in-rex). Do not add a Rex `pi` rule for TLH sessions.
- **Herdr.app** needs herdr-core 0.1.23 or later (check with `hc --version`; see its [changelog](https://github.com/herdrdev/herdr-core/blob/master/CHANGELOG.md#0123---2026-12-01)). Resume is on by default and needs no rule. Only kept terminals are resumed, and Herdr.app panes are kept. Panes opened before updating herdr-core have no resume token, so start `tlh` in a pane opened after the update. To opt out, export `TLH_PROGRAM_RESUME=0` from your shell startup config (for zsh, `~/.zshrc` or a file it sources) so new and restored panes inherit it. It only affects sessions started afterwards, so quit a running session to clear the command it already reported.
- **New sessions:** a new session resumes only after its first message, once Pi has a session file.
- **Quitting:** quitting `tlh` clears the command, so the pane restores as a plain shell.
- **Process title:** while the bridge is active, the process title is the wrapper name instead of `pi`. Rex then shows the generic node glyph instead of the Pi glyph, and Herdr.app can match the TLH `programs` entry. The Herdr TUI is excluded because it detects agents by process name.
- **PATH:** the terminal runs the resumed command on the login-shell `PATH`, which may find a different `tlh` install than the one you launched.

The bridge guarantees that unmodified, supported Pi only emits wrapper or clear reports and that its children get no token. It is not a boundary against hostile startup code, extensions or debuggers.

Manual recovery still works: Pi's exit hint prints a bare `pi --agent-dir ... --session <id>` that bypasses the wrapper, so resume that exact session with `tlh --session <id>`. For a session opened from outside the session dir, Pi prints a path-based hint instead; resume it with `tlh --session '<path>'`. Add `--session-dir` only if you deliberately use custom session storage, and never pass Pi's `--agent-dir`. `tlh -c` resumes the most recent session, and `/resume` picks one inside TLH.

#### Set up resume in Rex

1. Export `TLH_PROGRAM_RESUME=1` from your interactive shell config (for zsh, `~/.zshrc` or a file it sources), because Rex runs the resumed command through an interactive login shell.
2. Add this to Rex's `init.lua` (`REX_CONFIG` if set in the environment the Rex server starts with, otherwise `$XDG_CONFIG_HOME/rex/init.lua` or `~/.config/rex/init.lua` on macOS and Linux; `rex config check` prints the path it reads); the rule name must match your wrapper name if you use a custom one: `rex.set("resume.trust.tlh", { command = { "tlh", "--session", rex.match.uuid } })`. Then run `rex config check` and `rex config reload`.
3. Start `tlh` in a new Rex pane, since existing panes keep their old environment. `rex block call program_resume_records` in that pane should show a trusted `tlh` record.

#### Restored pane is blank

Observed with Rex 0.1.0-preview.25: Rex relaunches the command through `/usr/bin/login ... zsh +m -ilc`, so the shell is not the terminal's foreground process group. Prompt frameworks that enable job control while loading (seen with Powerlevel10k, whose gitstatus worker runs `setopt monitor`) then start `tlh` in the background. The TUI fails with `setRawMode ENOENT` (recorded in `<agent dir>/crashes.json`) and the shell is stopped.

Workaround: skip the prompt framework when zsh runs a command, which is when `ZSH_EXECUTION_STRING` is set. For Powerlevel10k, guard the instant-prompt block and the theme and config sourcing:

```zsh
# Near the top of ~/.zshrc: the instant-prompt block
if [[ -z ${ZSH_EXECUTION_STRING-} && -r "${XDG_CACHE_HOME:-$HOME/.cache}/p10k-instant-prompt-${(%):-%n}.zsh" ]]; then
  source "${XDG_CACHE_HOME:-$HOME/.cache}/p10k-instant-prompt-${(%):-%n}.zsh"
fi

# Wherever the theme and its config are sourced
if [[ -z ${ZSH_EXECUTION_STRING-} ]]; then
  source /path/to/powerlevel10k.zsh-theme
  [[ ! -f ~/.p10k.zsh ]] || source ~/.p10k.zsh
fi
```

This is a Rex relaunch issue and can affect other resumed TUIs too. Drop the guard once Rex runs resumed commands in the foreground.
