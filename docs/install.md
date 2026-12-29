# Install, update, and uninstall

## Install

Requires Node.js on `PATH` (the minimum is `engines.node` in `package.json`). TLH always installs its own pinned Pi (version in `config/pi-runtime/package.json`) into a private runtime at `~/.the-last-harness/runtime` — a sibling of the isolated agent dir. A global or pre-installed `pi` on your PATH is never used or modified, so you can keep both. Install or repair failures stop with an actionable error. Install, update and uninstall take an exclusive lock beside the runtime before changing a profile. An interrupted install or update leaves its lock behind. The next operation takes it over once none of the interrupted processes are running, including Pi or npm processes that outlived the installer. If TLH still refuses, for example because another computer left the lock, verify that the installer, updater or uninstaller and any Pi or npm processes it started have stopped. Then inspect any remaining `.tlh-profile-operation.lock` in the profile root and `.tlh-runtime-install.lock` or `.tlh-runtime-install.lock.reclaim` in its runtime directory. Remove only confirmed abandoned locks before retrying.

Run the one-liner:

```sh
curl -fsSL https://github.com/diegopetrucci/the-last-harness/releases/latest/download/install.sh | bash -s --
```

On supported platforms (linux/darwin × x64/arm64), it installs [Gnosis](https://github.com/skorokithakis/gnosis) and a managed `tk` ticket CLI. Support, pins, overrides, fallbacks, and failure behavior are owned by [Gnosis integration](integrations.md#gnosis-integration) and [Ticket integration](integrations.md#ticket-integration). Once the installation is finished, start `tlh` by running… you guessed it, `tlh`.

Normal `~/.pi/agent` settings are never mutated. The subagent orchestration runtime is first-party TLH code declared by this package, not a separate extension package that users must install or pin.

The installer is split into a stage-0 Bash bootstrapper (`install.sh`) and a stage-1 Node helper (`scripts/tlh-install.mjs`). Stage 0 parses the initial flags, preserves stdin `--dry-run` without downloads, and finds or fetches the matching stage-1 helper/support files from the selected release/ref; stage 1 runs the normal isolated install, settings merge, first-party resource provisioning, default-extension install, Gnosis and ticket setup, update metadata, and wrapper creation.

### Release installer integrity

The official generated GitHub Release `install.sh` asset embeds its release tag and a SHA-256 checksum for every support file it can fetch, including the conditional settings/keybinding files and bundled subagent prompts. For a matching release ref and the default official repository/base URL, stage 0 verifies every successfully fetched file in one pass before it executes stage 1. An explicit `--ref` or `TLH_REF` that repeats the asset's baked tag remains eligible for verification; a different ref or custom raw base is not. A required mismatch aborts and cleans up the temporary download root; an optional mismatch is removed and treated as unavailable, so tampered support bytes are never handed to stage 1. `--no-settings` still skips the conditional files and prompts as before. This authenticates fetched support bytes against the asset's embedded inventory; obtain the stage-0 asset itself from the official HTTPS GitHub Release or another trusted channel.

This guarantee does not apply to raw source installers, mutable or custom refs, forks, custom raw bases, or local checkout files. Those paths retain the existing canonicalization/local behavior and print an explicit integrity-not-enforced notice when they need remote support files; they must not be treated as release-verified. For recovery after a failed or suspect fetch, inspect the reported ref/source and rerun the official latest-release command above, or select a known-good pinned release tag. To roll back an installed profile, use its isolated settings backup or rerun the desired pinned release installer; normal `~/.pi/agent` configuration is never changed.

## Installer compatibility boundary

Only the generated GitHub Release `install.sh` asset is pinned and integrity-verifiable for its tag: the release workflow bakes the matching tag and support-file SHA-256 inventory into that stage-0 asset, so later changes on `main` cannot silently change the verified bytes for that release. A matching generated asset is the canonical stage-0 handoff and verifies support files directly instead of self-refreshing; explicit matching `--ref`/`TLH_REF` values remain eligible for that direct path. Every raw source `install.sh`, including current and tag copies, defaults `REF` to `main` unless the caller passes the matching `--ref`; raw, mutable, custom, and local paths are not release-verified. Remote/stale stage-0 installers self-refresh from the requested ref before any manifest-driven support-file downloads. This policy does not promise support for arbitrary old TLH runtimes.

## More ways to install

- Pinned to a release tag for future updates:

```sh
curl -fsSL https://github.com/diegopetrucci/the-last-harness/releases/download/v0.55.0/install.sh | bash -s -- --track pinned-tag
```

- Any remote branch, eg `main`:

```sh
curl -fsSL https://raw.githubusercontent.com/diegopetrucci/the-last-harness/main/install.sh | bash -s -- --ref main --track ref
```

When installing from `main`, the installer automatically uses separate defaults so that a main-track install does not collide with a stable-release install: the wrapper command defaults to **`tlh-main`** (instead of `tlh`) and the isolated agent dir defaults to **`~/.the-last-harness-main/agent`** (with a private runtime at `~/.the-last-harness-main/runtime`). You can override either default back to the release values by passing explicit flags:

```sh
curl -fsSL https://raw.githubusercontent.com/diegopetrucci/the-last-harness/main/install.sh | bash -s -- \
  --ref main --track ref \
  --wrapper-name tlh --agent-dir ~/.the-last-harness/agent
```

Or set the equivalent environment variables on the `bash` side of the pipe so the installer process inherits them (assigning them before `curl` would scope them to `curl` only, not to `install.sh`):

```sh
curl -fsSL https://raw.githubusercontent.com/diegopetrucci/the-last-harness/main/install.sh | \
  TLH_WRAPPER_NAME=tlh TLH_AGENT_DIR=~/.the-last-harness/agent bash -s -- --ref main --track ref
```

These alternatives keep TLH isolated, but they are not the official latest stable install path. On interactive startup, TLH identifies those installs with a footer track label such as `TLH v0.55.0`, `TLH main`, `TLH local`, or `TLH unknown`. Official latest-release installs omit that footer label, though interactive starts may still show a quiet startup tip. A `main` ref install also appends its persisted installed checkout commit subject as a dim suffix, for example `TLH main • Add the main footer subject`; after the background GitHub comparison succeeds, it may append `1 commit behind origin/main` or `N commits behind origin/main`. Older main-track state without that metadata continues to show `TLH main`, and current, divergent, failed, or unavailable comparisons show no behind suffix.

The footer shows `TLH unknown` if install metadata lacks a repository, recognized track, package source, or explicit default-source flag. All tracks except `custom` also need a ref. Use `tlh version --json` to see the repository, track and ref independently. Plain `tlh version` omits the ref when the track is unknown. For updates, a repository and recognized track identify the install. A normal update can also infer the track from a GitHub package in settings. Recovery reads the recorded metadata directly.

## Installer options

The installer's flags and environment overrides are listed by `install.sh --help` (for the release installer: `curl -fsSL <release install.sh URL> | bash -s -- --help`).

Example pinned-tag install:

```sh
curl -fsSL https://github.com/diegopetrucci/the-last-harness/releases/download/v0.55.0/install.sh | bash -s -- --track pinned-tag
```

The `tlh` wrapper passes other arguments through to Pi unchanged, but refuses Pi's own `--agent-dir` flag (and `--agent-dir=...`) with a non-zero exit because the isolated profile is fixed at install time; re-run the installer with `--agent-dir` to change it.

## Update

You can just run `tlh update`.

This refreshes the isolated checkout according to your update track and re-merges installer defaults. Between releases it keeps the files and dependencies that did not change. Latest-release installs move to the newest GitHub Release, pinned-tag installs stay on their pinned tag, and `main`/ref installs keep following that ref. `tlh update` also repairs the private Pi runtime at `~/.the-last-harness/runtime` back to the pinned version when needed. After the successful install/update work, TLH prunes only recognized Node/Bun version-key directories under the runtime's `node-compile-cache`, preserving unexpected entries and refusing symlinked cache paths; it then runs the pinned private `pi --version` once with the isolated compile-cache path to pre-warm the cache. This maintenance runs at install/update cadence, not during interactive launches. If you are updating from an older install without `tlh update`, rerun the latest-release installer once. Installer dry-runs report compile-cache keys that would be pruned and the pre-warm command without deleting or executing either action.

TLH also keeps compiled extension files inside the private runtime rather than in the system temp folder, so clearing temp files no longer slows the next launch. An update that keeps the same Pi leaves these files alone and only recreates their folder if it is missing. An update that replaces Pi copies them to the new runtime, unless jiti (Pi's extension compiler) changed version or the files total more than 50 MB; then the new folder starts empty and the next launch is slower. You can delete the files while TLH is closed, but keep the folder itself. Uninstalling the private runtime removes them too. If the user running TLH cannot write to the runtime (for example, in a container where it was installed as root), extensions are compiled on every launch.

If a Git download over HTTP or HTTPS stalls, Git reports “Operation too slow”. Check the connection and retry `tlh update`. The installer respects `GIT_HTTP_LOW_SPEED_LIMIT` and `GIT_HTTP_LOW_SPEED_TIME` if you set them in the environment; otherwise it sets them to `1` byte per second and `30` seconds. These defaults, like values you set in the environment, override `http.lowSpeedLimit` and `http.lowSpeedTime` from your Git config, so use the environment variables to change the limits.

If TLH starts with the notice ``TLH extension updates are available. Run `tlh update --extensions` to update them.``, that notice refers to isolated extension/package updates only. `tlh update --extensions` runs the upstream package refresh against the TLH profile without changing installer-managed checkout state, wrapper files, or update-track metadata. Installer-track and installer-owned options such as `--track`, `--ref`, `--repo`, `--package-source`, `--force`, `--no-settings`, and `--no-wrapper` require plain `tlh update` instead.

The install-track footer label (see [More ways to install](#more-ways-to-install)) is informational only; it does not change your isolated install or auto-update anything.

- If you installed from a pinned release tag, a non-stable git ref, or another custom update track while still using the default TLH repo/package source, return to the official latest stable release track with:

```sh
tlh update --track latest-release
```

- If you installed from a custom package source, a non-default repo/fork, or TLH reports missing/invalid install metadata, return to the official latest stable release path by rerunning the official latest-release installer:

```sh
curl -fsSL https://github.com/diegopetrucci/the-last-harness/releases/latest/download/install.sh | bash -s --
```

Normal updates keep Gnosis and ticket integration enabled and refresh the managed `gn` and `tk` when their pins change; see [Gnosis integration](integrations.md#gnosis-integration) and [Ticket integration](integrations.md#ticket-integration) for the behavior, opt-outs, and fallbacks. Existing repo-local `.gnosis` and `.tickets` data is left in place. `tlh update` also refreshes the TLH entry in Herdr.app unless you opted out; see [Herdr.app integration](#herdrapp-integration).

The updating process is intentionally conservative, and won't replace your custom extensions, themes, and so on. If you spot anything that was overridden, [please open an issue](https://github.com/diegopetrucci/the-last-harness/issues).

TLH now records installer-owned bundled-extension provenance in the isolated settings at `tlh.defaultExtensionProvenance.managedPackageIdentities`. Older installs that do not have this metadata migrate it on the next installer run or `tlh update`: matching legacy bundled defaults are treated as TLH-managed once so retired defaults can still be cleaned up. After that metadata exists, retired-default cleanup only removes package identities still marked as TLH-managed, so a package you later re-add manually with the same source is left alone.

### Concurrent settings writes

Install, update, `tlh doctor --repair`, and `tlh defaults` coordinate `settings.json` writes with running tlh sessions through Pi's `settings.json.lock` and an exact-bytes check. If settings change while install, update, `tlh doctor --repair`, or `tlh defaults enable`/`disable` is preparing a write, TLH re-plans from the fresh settings a couple of times and then fails with `settings changed concurrently`; nothing is written, so close running tlh sessions or retry. `tlh defaults migrate-mcp --apply` does not re-plan: on a conflict it aborts, undoes only the writes it can verify as its own (never a file replaced by someone else), and reports what remains. If the lock stays held you get a lock-timeout error naming `<agent-dir>/settings.json.lock`: retry, and only remove that directory manually after stopping every tlh and Pi process that uses this profile. TLH never breaks another process's lock. Concurrent first creation of `settings.json` is not protected (a Pi limitation). `keybindings.json` and the subagent `config.json` are not coordinated. For the MCP adapter cutover, see [Automatic installer cutover](mcp.md#automatic-installer-cutover).

### Switching from a local package source

During install or update, the resolved package source is supplied to the settings merger. When that source is canonical, the settings merge checks each local registration's `<resolved-source>/package.json` and removes confirmed local registrations even when the user does not pass `--package-source`. An update from a local package source does not switch registrations to canonical unless its resolved source is canonical. Relative sources are resolved from the isolated profile directory, not the command's working directory; absolute paths, `~` paths, and supported absolute or localhost `file:` forms are also recognized. TLH removes a registration only when that manifest is valid JSON with the exact name `the-last-harness`. It never executes package code or deletes the package directory. A merger invocation without a source, such as an internal doctor drift check or repair, does not authorize this cleanup.

Missing, unreadable, malformed, non-TLH, and unsupported-path manifests are insufficient evidence and remain registered for manual review. Relative `file:` URLs and `file:` URLs with non-localhost hosts are unsupported by this check and are deliberately left in place. If a duplicate remains, inspect the exact source and remove only the stale settings registration yourself before rerunning the update. The merge changes only the isolated settings and keeps the existing settings backup; to roll back, copy the appropriate `settings.json.backup-*` file over `settings.json` in the same isolated profile. This restores registrations but does not alter package directories.

### Migration from the retired external subagent package

Subagent orchestration now ships inside TLH. During install/update, stage 1 captures any retired external subagent entry that TLH owns before settings merge, attempts to remove its npm dependency or guarded git checkout, removes the settings/provenance entry, provisions the first-party config and copied minor-agent definitions, and then refreshes the remaining extensions. Retry-preserved ownership evidence applies specifically to the npm uninstall path: a failed uninstall or remaining npm declaration/install stops before merge so the next run can retry.

Git checkout cleanup is guarded and best-effort. An unsafe path, symlink, non-directory, or removal failure emits a warning but does not stop settings merge; settings/provenance can therefore converge while an inert checkout remains beneath `<agent-dir>/git`. Inspect only the exact path printed in the warning—for example with `git -C "<exact-checkout-path>" remote -v`—and, after confirming it is the retired checkout, remove that exact directory manually. Do not broadly delete `<agent-dir>/git`, which can contain unrelated user-owned packages.

Ownership stays conservative. On a profile with `tlh.defaultExtensionProvenance`, only a matching identity listed there is auto-removed. A pre-provenance profile is treated as a legacy TLH profile for the old default npm/git identities. A matching entry that is provably manual is preserved. Local/path packages are recognized by neither the ownership migration nor the runtime coexistence guard; remove or disable an external local/path subagent resource in its original scope before a normal TLH launch, or duplicate tools may register. Stale `subagents` or `pi-subagents` values are removed from `tlh.disabledDefaultExtensions` because the first-party runtime is no longer a default-extension opt-out.

If a recognized external npm/git subagent entry remains in user or project settings, the first-party runtime refuses to register duplicate tools and warns with the scope it found. Remove that manually owned source with `tlh remove <source>` (user scope) or `tlh remove <source> -l` (project scope), run `tlh update`, and restart. Back up and inspect unfamiliar files first.

The project custom-agent cutover is separate from retired external-package cleanup. TLH removes generic custom-agent discovery from active-profile `agents/**`, global `~/.agents`, project `.pi/agents/**` and `.agents/**`, configured `subagents.agentDirs`, and installed-package/extra-directory definitions—not merely their ability to authorize `embedded.*`. Those definitions no longer appear in TLH's custom-agent `list`/`get` or direct-dispatch inventory. Settings/default overrides cannot create or authorize a custom target. Canonical installer-managed packaged TLH roles remain available from fixed `<agent-dir>/tlh/agents/subagents/<role>.md` paths; they are not restored through generic discovery or `subagents.agentDirs`. Install/update does not silently migrate or delete the removed-source files. Move any definition you still need to the exact trusted Git-root path `.tlh/agents/custom/<UPPERCASE-SLUG>.md`, derive its lowercase frontmatter `name` from the uppercase filename stem (for example, `REPO-HELPER.md` → `name: repo-helper`), retain `package: embedded` and a non-empty `description`, and declare needed tools explicitly. Then persist project trust before dispatching from an enabled primary. See [custom-subagents.md](custom-subagents.md) for safety limits, process timing, and undo. If install/update preserves an existing `subagents.agentDirs` setting, that value is inert for TLH custom-agent authorization and canonical minor discovery; remove it manually whenever you want to clean up stale configuration.

There is no `tlh defaults disable subagents` path; see [subagents.md](subagents.md) for runtime behavior and diagnostic details.

## Update checks and opt-outs

At launch, TLH checks GitHub Releases in the background at most once per day and warns once per interactive TLH process launch when a newer release is available. Official `main` ref installs use that same non-blocking daily check to compare the persisted checkout commit with GitHub `main`; only an ancestor that is behind gets the footer count. It never auto-updates. Set `PI_OFFLINE=1` to disable both checks; it is the only opt-out. `PI_OFFLINE=1` also makes `tlh update` refuse to run network work.

Release builds send pseudonymous telemetry from interactive runs; signals, filters, and every opt-out are owned by [telemetry.md](telemetry.md#opting-out).

### Bundled default extensions

Plain `tlh update` also refreshes bundled default extension packages. Bundled npm defaults are installer-pinned to explicit versions from `config/default-extensions.json`, while any remaining TLH git-fork defaults stay pinned to their tagged refs; TLH only changes those managed versions when a TLH release updates the bundle. The first-party subagent runtime is refreshed with the TLH package itself rather than through this default-extension update path.

`pi-quiet-tools` is a mandatory, always-on, renderer-only TLH default (source pinned in `config/default-extensions.json`). Historical `quiet-tools` and `compact-bash` opt-outs do not apply: install/update removes those invalid opt-out IDs, migrates recognized old sources, and enforces the verified source and extension loading while preserving unrelated settings and package metadata. There is no supported `tlh defaults disable` or off recommendation for this default. Its `/quiet-tools` command is read-only status for the installer-managed source only; Ctrl+O and per-row expansion still show native full output, and separately loaded third-party extensions are outside this renderer guarantee.

## Fullscreen TUI

The interactive terminal UI runs in fullscreen mode by default (`tuiMode: "fullscreen"`). In fullscreen mode Pi owns the viewport: the transcript scrolls within the terminal window, the editor and status area stay fixed, and mouse-wheel scroll events go to the transcript rather than terminal history.

TLH does not set a `tuiMode` override in its packaged defaults (`config/settings.defaults.json`), so Pi's `"fullscreen"` default applies to all TLH sessions.

**To keep normal terminal scrollback**, set `tuiMode` to `"regular"` in your isolated profile settings:

```json
{
  "tuiMode": "regular"
}
```

Edit `~/.the-last-harness/agent/settings.json` directly, or open `/settings` and set **TUI mode** to `regular`. You can also pass `--tui-mode regular` as a per-run flag. To revert to fullscreen, set the value back to `"fullscreen"` or remove the key.

The setting is user-owned and survives `tlh update` and installer reruns. `tlh doctor --repair` does not modify `tuiMode`; it only fills missing keys that TLH actively manages (it likewise leaves `compaction.reserveTokens` alone; see [Compaction reserve default](#compaction-reserve-default)).

## Default theme

TLH ships `theme: "system"` as a packaged default. The `system` theme is Pi's built-in terminal-adaptive palette: Pi queries the terminal's foreground, background, and ANSI colors at launch and builds a matching color scheme, so TLH matches your terminal rather than bringing its own fixed palette. When the terminal switches between light and dark, Pi rebuilds the theme automatically.

The installer fills a missing `theme` key with `"system"` using the same append-if-missing merge used for all packaged defaults. An **existing explicit value is never replaced** by a normal install or `tlh update`—this applies equally to `"the-last-harness"` (the previous default) and any other custom theme you have set. Retaining your existing choice means you see no change unless you deliberately update it.

To switch to the `system` theme yourself, open `/settings`, select **Theme**, and choose **system**. Or edit `~/.the-last-harness/agent/settings.json` directly:

```json
{
  "theme": "system"
}
```

To revert to the TLH-bundled custom palette instead, set `theme` to `"the-last-harness"` (the theme JSON ships with the package and remains selectable).

If an existing isolated profile still selects `the-last-harness`, an interactive primary TLH launch shows this one-off informational notice:

> TLH can now follow your terminal's theme colors. To switch: /settings → Theme → system.

The notice never changes the selected theme. After the notice is displayed, TLH records `legacyThemeNoticeDisplayed: true` in the profile-scoped `~/.the-last-harness/agent/tlh/startup-state.json` marker file. To show it again, remove only that property from the active profile's `tlh/startup-state.json` (preserving the other startup state) and launch TLH interactively; resetting the marker does not change the theme.

Running `tlh update --force` (or equivalently `bash install.sh --force`) passes `--force` to the settings merger, which overwrites existing scalar values—including `theme`—with the current packaged defaults. `tlh doctor --repair` does not accept a `--force` option and never overwrites an existing theme value; it only fills in missing keys. Use `/settings` or manual edits to re-set your preferred theme after a forced update if needed.

## Pi-native prompt-cache warming

See [prompt-cache warming](subagents.md#prompt-cache-warming) for modes, install/update merge behavior, limits, and legacy cleanup; configure it in the isolated profile's `settings.json`.

## Compaction reserve default

TLH no longer ships a `compaction.reserveTokens` default, so Pi's own default reserve applies (see [child context-window policy](subagents.md#child-context-window-policy) for effective context caps). The reserve controls when auto-compaction starts. You may set `compaction.reserveTokens` yourself (or use a `compaction.modelOverrides` entry for small-window models); install, update, and `tlh doctor --repair` never write or overwrite it.

TLH previously shipped `49152` and marked it with `tlh.compactionReserveTokensManaged: true` ([#785](https://github.com/diegopetrucci/the-last-harness/issues/785)). A one-time cleanup runs during settings merge (install, update, `update --force`, and `doctor --repair`), only on profiles that still carry that marker: it removes `compaction.reserveTokens` when it is still `49152` (dropping `compaction` if that leaves it empty), keeps any other value, and always clears the marker. Without the marker nothing is touched, even a value of `49152`; other `compaction` keys such as `modelOverrides` are always preserved. `--no-settings` skips the settings merge entirely.

Summaries still grow with the session, so very long sessions can leave little room for a summary, particularly in small windows.

## Herdr.app integration

Install and `tlh update` register TLH in the [Herdr](https://herdr.dev) desktop app so it shows TLH's own name, icon, and launcher. This is the only installer write outside the isolated TLH profile.

Herdr.app v0.1.15+ ships its own built-in TLH entry ([herdrdev/herdr-app#676](https://github.com/herdrdev/herdr-app/pull/676)), and Herdr layers `programs.tlh` over it field by field. On those versions the installer entry mainly points `run` at the actual wrapper (a non-default one like `tlh-main`, or one not on the app's `PATH`); on older Herdr.app it also supplies the name and icon.

What is written, in the Herdr.app home (`$HERDR_APP_HOME` when set, otherwise `~/.config/herdr-app`):

- A `programs.tlh` entry in `programs.json`: `{"name": "TLH", "icon": "tlh/tlh.svg", "tint": false, "run": ["<wrapper path>"]}`. `run` is the actual wrapper path the installer wrote, so it differs for installs with a non-default wrapper (for example `tlh-main` for `main`-ref installs). With `--no-wrapper`, `run` is omitted. TLH owns the whole `programs.tlh` object and replaces it on each run; all other programs and top-level keys are preserved.
- The icon at `tlh/tlh.svg` inside the app home. It lives in a TLH-owned `tlh/` folder because Herdr rewrites its own `icons/` folder on start.

Safety bounds:

- The app home is never created. If it does not exist (Herdr.app is not installed), the step is skipped with a note.
- An existing `programs.json` is backed up (`programs.json.backup-herdr-<timestamp>`) before its first change. An entry that is already current writes nothing and creates no backup.
- Invalid JSON, a non-object root, a non-object `programs` value, a non-directory `tlh/` path, or a symlinked `programs.json`, `tlh/`, or icon file is reported and left untouched.
- The app home is skipped with a warning when it physically resolves (symlinked ancestors included) to `~/.pi`, the isolated agent dir, `$HOME`, or `/`, so a misconfigured `HERDR_APP_HOME` cannot touch those locations.
- Writes are atomic (temp file, then rename), and an existing file's permissions are kept.
- Any failure is a warning, never an install failure. `--dry-run` only reports what would change.

Opt out by setting this in `~/.the-last-harness/agent/settings.json`:

```json
{ "tlh": { "herdrApp": { "enabled": false } } }
```

The opt-out is persistent, so it applies to later `tlh update` runs too. It skips install/update writes only: it does not remove an existing entry, and it does not stop [uninstall](#uninstall) cleanup. On Herdr.app v0.1.15+, Herdr's built-in TLH entry still applies when TLH writes no entry.

Herdr has a single `programs.tlh` key. Multiple TLH installs on one machine (for example a `tlh-main` dev install alongside a release install, or a fork) overwrite each other's `run`. Uninstall only removes the entry (and then `tlh/tlh.svg`) when this install owns it: `run` is absent or points to this install's wrapper (both compared as physical paths). If `run` points elsewhere, it leaves both untouched and prints a note naming the other run path. Set the opt-out in installs that should not own it.

To undo manually, delete the `tlh` key from `programs` in `programs.json` (back it up first) and remove the `tlh/` folder from the app home. On v0.1.15+, Herdr then falls back to its built-in TLH entry.

## Doctor

Run `tlh doctor` to inspect the active isolated TLH profile. It is read-only by default: it reports settings drift, missing bundled subagent prompt copies, managed-helper/runtime hints, and prerequisite issues without modifying the profile, creating backups, or touching normal `~/.pi/agent`.

Use `tlh doctor --repair` only when you want the narrow guarded repair path for TLH-owned isolated-profile drift. It can reapply packaged settings defaults, restore bundled subagent prompts, and reinstall managed `gn` and `tk` helpers. It does **not** replace the private runtime or configure user-owned prerequisites such as `gh` auth, EXA keys, or MCP config.

When `--repair` updates `settings.json`, TLH keeps the existing backup behavior and writes a `settings.json.backup-*` file first. To undo a repair, restore the backup you want or rerun `tlh update` to bring the isolated profile back to installer-managed defaults.

## Uninstall

Run the one-liner from the release asset:

```sh
curl -fsSL https://github.com/diegopetrucci/the-last-harness/releases/latest/download/uninstall.sh | bash -s --
```

If you installed from `main` (which defaults to the `tlh-main` wrapper and `~/.the-last-harness-main/agent`), the uninstaller has no `--ref` auto-detection, so you must supply the matching flags explicitly:

```sh
curl -fsSL https://github.com/diegopetrucci/the-last-harness/releases/latest/download/uninstall.sh | bash -s -- \
  --wrapper-name tlh-main --agent-dir ~/.the-last-harness-main/agent
```

The script removes the isolated agent dir under `~/.the-last-harness/agent`, the `tlh` wrapper, and the private Pi runtime at `~/.the-last-harness/runtime` when a valid ownership marker (`.tlh-runtime-owned` inside the runtime directory) is present. An unmarked or pre-marker runtime is skipped and a manual-removal hint is printed instead. If the agent dir exists without its TLH install-state marker, it is preserved while independently owned runtime and managed-wrapper cleanup can continue; the uninstaller prints an actionable warning and exits nonzero so the incomplete cleanup is visible. A legacy `~/.local` pi is handled separately (see [Pi removal decision](#pi-removal-decision)). The parent dir `~/.the-last-harness` is removed only when empty after the agent dir is gone. Normal Pi config at `~/.pi/agent` is never touched.

The uninstaller also removes the TLH entry from the Herdr.app home, backing up `programs.json` first and keeping the app home and existing backups; see [Herdr.app integration](#herdrapp-integration). It does this even when `tlh.herdrApp.enabled` is `false`. If `programs.json` is a special file such as a named pipe, uninstall warns and leaves the file and icon in place, including during a dry run. Only when it removed the entry itself does it delete `tlh/tlh.svg`, then the `tlh/` folder if that is now empty (never `rm -rf`); a leftover `tlh/` folder when the key was already absent, or any foreign files in it, are kept with a note. If another install owns the entry (its `run` is not this wrapper), the entry and icon folder are left in place with a note. The whole step is refused with a warning when the app home resolves to `~/.pi`, the TLH agent dir, profile root, or runtime dir being uninstalled, `$HOME`, or `/`. It runs even when there is no wrapper or agent dir left to remove.

The uninstaller also accepts the default profile through a symlinked `HOME` or a symlinked ancestor on `HOME`'s own path, after validating its physical target. Exact platform root aliases remain supported; other symlinked profile parents, symlinked agent roots, and profile descendants remain refused. For an explicit agent path reached through an unrelated alias, pass its canonical physical path instead; this keeps symlink aliases from expanding recursive deletion authority.

### Uninstaller flags

The uninstaller prints its plan and then proceeds immediately — there is no confirmation prompt. Use `--dry-run` to preview what would be removed without performing any removals.

| Flag                  | Description                                                                                                                                                                                                                                            |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `--dry-run`           | Print planned actions without performing any removals.                                                                                                                                                                                                 |
| `--force-include-pi`  | Removes the private runtime when a valid ownership marker is present; if the runtime is unmarked, it is still skipped with a manual-removal hint. Also the only way to remove a legacy `~/.local` pi; see [Pi removal decision](#pi-removal-decision). |
| `--keep-pi`           | Skip runtime and pi removal even when install-state says `piInstalledByTlh=true`.                                                                                                                                                                      |
| `--agent-dir DIR`     | Override isolated agent dir (default: `~/.the-last-harness/agent`). Only the agent dir is removed; the parent dir is cleaned up only if empty.                                                                                                         |
| `--bin-dir DIR`       | Override wrapper install dir (default: `~/.local/bin`).                                                                                                                                                                                                |
| `--wrapper-name NAME` | Override wrapper command basename (default: `tlh`).                                                                                                                                                                                                    |
| `--quiet`             | Suppress non-essential output (errors and summary always shown).                                                                                                                                                                                       |
| `--verbose`           | Print each removal command before executing it.                                                                                                                                                                                                        |
| `-h`, `--help`        | Show help.                                                                                                                                                                                                                                             |

`--force-include-pi` and `--keep-pi` are mutually exclusive.

### Pi removal decision

TLH records ownership of the private Pi runtime via a marker file (`.tlh-runtime-owned`) written inside `~/.the-last-harness/runtime` at install time. The uninstaller validates this marker (fail-closed: verifies the recorded runtime path matches the resolved directory, the directory is not a symlink, and a positive Pi layout is present) before removing the runtime. Install-state `piInstalledByTlh=true` alone is no longer sufficient — without a valid marker, the runtime is skipped and a manual-removal hint is printed. Older installs without the marker gain it automatically on the next `tlh update` or installer rerun; after that, uninstall can auto-remove as normal. A legacy `~/.local` pi is never removed automatically, because the uninstaller cannot tell whether TLH or the user installed it; it is removed only with an explicit `--force-include-pi`, and only when the private runtime is absent and `~/.local/bin/pi` exists. To remove it by hand: `npm uninstall -g --ignore-scripts --prefix "$HOME/.local" @earendil-works/pi-coding-agent`.

| Condition                                                 | Effect                                                                                                                                                                                                                                 |
| --------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| valid `.tlh-runtime-owned` marker, `origin=created`       | private runtime (`~/.the-last-harness/runtime`) removed (`rm -rf`); legacy `~/.local` pi is **not** removed unless `--force-include-pi` is also passed                                                                                 |
| valid `.tlh-runtime-owned` marker, `origin=migrated`      | surgical removal: `npm uninstall -g --prefix …` removes Pi only; `lib/package.json` and `lib/package-lock.json` are also removed when their `name` is exactly `tlh-pi-runtime` (the TLH runtime manifest); foreign files are preserved |
| marker absent or invalid (unmarked or pre-marker runtime) | private runtime **skipped** — manual-removal hint printed; `piInstalledByTlh=true` alone does not override this                                                                                                                        |
| `--force-include-pi` flag                                 | removes private runtime when a valid marker is present (skipped with a hint if unmarked); also removes legacy `~/.local/bin/pi` if present and the private runtime is absent                                                           |
| `--keep-pi` flag                                          | keeps everything — skips runtime and pi removal                                                                                                                                                                                        |

### What stays behind

The uninstaller never auto-removes:

- **`~/.pi`** — Pi's own user config directory. To remove it manually: `rm -rf ~/.pi`
- **Private TLH Pi runtime (when kept)** — if you pass `--keep-pi`, if the runtime has no valid ownership marker (unmarked or pre-marker install), or if install-state is `false`/absent, the runtime at `~/.the-last-harness/runtime` is left in place; remove it manually: `rm -rf ~/.the-last-harness/runtime`.
- **Separately-installed pi** — any `pi` you installed independently of TLH is left in place and never touched by tlh.
- **Legacy `~/.local` pi** — see [Pi removal decision](#pi-removal-decision).
- **Repo-local `.gnosis/`, `.tickets/`, and `.pi-subagents/` data** — per-repository and managed separately. `.pi-subagents/` can contain child artifacts worth inspecting after a failed run. To remove all three from a repo after reviewing them: `rm -rf .gnosis .tickets .pi-subagents`

### Manual removal

If you prefer to skip the script entirely:

```sh
rm -f ~/.local/bin/tlh
rm -rf ~/.the-last-harness
```

This removes the isolated agent dir, the private Pi runtime at `~/.the-last-harness/runtime`, and the managed `tk` copy under the TLH profile, along with any remaining TLH-owned legacy profile artifacts inside `~/.the-last-harness`. A legacy `~/.local` pi is not covered; see [Pi removal decision](#pi-removal-decision).

## Backup retention

Installer-written backups at the isolated-profile root (`settings.json.backup-*`, `keybindings.json.backup-*`, including TLH's marker variants such as `.backup-before-install-*`) are pruned automatically on install and update: any backup older than ~28 days is removed, but the two newest backups are always kept regardless of age. This pruning is scoped strictly to the isolated profile (`~/.the-last-harness/agent`) and never touches `~/.pi`. If you want to keep a particular backup indefinitely, copy it to a location outside the isolated profile before it ages out. `settings.json.bak-*` files written by TLH's in-session settings commands (see [commands.md](commands.md)) use a different name and are not pruned; remove them manually when no longer needed. Backups created beside the first-party subagent config (`extensions/subagent/config.json.backup-*`) are not covered by root-profile backup pruning and are retained until manually removed. After inspecting them, remove only matching files from `<agent-dir>/extensions/subagent/`; do not remove the active `config.json` or recursively clean the isolated profile.

## First-party subagent configuration

The installer provisions the first-party runtime's isolated config at `<agent-dir>/extensions/subagent/config.json` and enforces TLH's managed attention policy there. The enforcement, retired-key scrubbing, backup, dry-run, `tlh doctor --repair`, and rollback behavior are owned by [subagents.md](subagents.md#configuration-and-diagnostics); the installer logic lives in `scripts/lib/tlh-install-subagents.mts`. Changes apply only to the isolated TLH profile and never the normal `~/.pi/agent` configuration.

### Execution limits and migration

Execution time is bounded per child instance by its role definition, not by the model or caller. The retired shared `execution.maxRunTimeMs` key is ignored with a warning and install/update leave it untouched. Ceilings, override precedence, the custom-agent fallback, `timeoutMs` rejection, and migration/rollback are owned by [subagents.md](subagents.md#timeout-ownership-and-execution-ceilings) and [custom-subagents.md](custom-subagents.md#execution-budget-and-recovery).

Pause/resume, budget exhaustion, rollback, and the custom-agent fallback are owned by [subagents.md](subagents.md#timeout-ownership-and-execution-ceilings) and [custom-subagents.md](custom-subagents.md#execution-budget-and-recovery); installs and updates never edit the normal `~/.pi/agent` configuration.

## gh CLI prerequisite (for librarian)

The `librarian` subagent performs read-only GitHub research using the `gh` CLI and `git`. Install `gh` from <https://cli.github.com/> and authenticate with `gh auth login` before using librarian. Run `gh auth status` to confirm. Without an authenticated `gh`, librarian reports what it could not verify rather than silently failing.

## Security note

The one-line installer and `tlh update` run shell commands on your machine, install the upstream Pi npm package per-user into a private runtime at `~/.the-last-harness/runtime` and bundled default extensions, install managed Gnosis and `tk` binaries into the isolated TLH profile when needed, create an isolated Pi profile, write a wrapper command, and (unless opted out) add a TLH program entry to an existing Herdr.app home (see [Herdr.app integration](#herdrapp-integration)). Managed bundled npm extension sources are pinned to explicit versions in `config/default-extensions.json`. Managed Gnosis and `tk` pins and verification are described in [Gnosis integration](integrations.md#gnosis-integration) and [Ticket integration](integrations.md#ticket-integration); TLH does not install `tk` globally or through Homebrew. Review `install.sh` and the stage-1 helper it fetches (`scripts/tlh-install.mjs`) before piping to `bash` if you prefer. At launch, TLH may contact GitHub Releases to check for new TLH versions unless disabled with the [update-check opt-outs](#update-checks-and-opt-outs). This repo does not create, read, or modify API keys or auth files.
