# MCP adapter

TLH ships a scoped package of `pi-mcp-adapter` as the non-critical bundled default `mcporter`, pinned to a published `npm:@diegopetrucci/pi-mcp-adapter` version (see `config/default-extensions.json`). The adapter provides TLH's proxy-first MCP gateway and lazy-loading startup behavior without making MCP a critical part of the profile.

When the MCP status line is visible, TLH appends an approximate retained-context estimate such as `MCP: 1/1 servers, atlassian • (3.2% of context)`. The estimate includes active MCP tool definitions plus retained MCP tool calls and results in the current context. It is a local display aid, not a provider billing value, and may change after messages, tool results, branch changes, compaction, or MCP activation change what remains in context.

## Default usage

TLH uses the adapter in a proxy-first way: by default you get one `mcp` tool that routes requests to your configured MCP servers, instead of exposing every MCP tool directly. All packaged primary and minor agents declare this generic gateway while preserving their other tools.

- Primary agents and `developer` may call the gateway within their authorized task scope and existing role boundaries.
- Read-only minors are instructed to avoid mutations and escalate uncertain side effects. This is prompt guidance, not gateway enforcement; the gateway itself may still expose a tool with side effects.
- The packaged `test-runner` is the intentional unrestricted exception: it may use assigned generic MCP steps to discover, connect to, and invoke any configured server/tool, including tools that change server-side state. Its exact validation-ticket and repository/ticket restrictions still apply.

Direct `mcp:*` child tools remain filtered out, and `MCP_DIRECT_TOOLS=__none__` prevents an unset direct-tool setting from bootstrapping configured direct tools.

Common slash commands:

- `/mcp` — show adapter status.
- `/mcp setup` — walk through MCP setup.
- `/mcp tools` — list available MCP tools.
- `/mcp reconnect` — reconnect all configured servers.
- `/mcp reconnect <server>` — reconnect one server.
- `/mcp-auth <server>` — complete OAuth login for one server.

## Configuration

- Bundled default id: `mcporter`
- Extension source: the `mcporter` entry in `config/default-extensions.json`
- Shared server config: `~/.config/mcp/mcp.json`
- TLH/Pi native config: `${PI_CODING_AGENT_DIR}/mcp.json` (by default `~/.the-last-harness/agent/mcp.json`)
- Project shared config: `.mcp.json`
- Project Pi native config: `.pi/mcp.json`
- Global adapter-owned config: `${PI_CODING_AGENT_DIR}/mcp-adapter.json`
- Project adapter-owned config: `.pi/mcp-adapter.json`

Use the shared `mcp.json` files for server definitions. Use `mcp-adapter.json` for adapter-owned `settings`, imports, and overrides; do not put those adapter-specific options in a native Pi `mcp.json`.

### Configuration precedence and native translation

For the normal TLH profile, these sources are applied in order. Most layers merge same-named server entries field by field, so partial adapter overrides retain unset definition fields rather than replacing the complete server definition. Explicit transport overrides (`command`, `url`, or `socket`) discard incompatible fields from the other transport; when a changed `url` is applied, inherited URL-bound authentication material (`headers`, `bearerToken`, `bearerTokenEnv`, `bearerTokenStore`, `requestHeadersCommand`, `caFile`, object-valued `auth`, and non-`false` `oauth`) is cleared, while authentication explicitly supplied by the higher-precedence definition remains. The native project `.pi/mcp.json` entry replaces a matching native `${PI_CODING_AGENT_DIR}/mcp.json` entry before the project adapter override is applied:

1. `~/.config/mcp/mcp.json`
2. `${PI_CODING_AGENT_DIR}/mcp.json`
3. `${PI_CODING_AGENT_DIR}/mcp-adapter.json`
4. opted-in ancestor `.mcp.json` and `.pi/mcp-adapter.json` files, farthest first
5. `.mcp.json`
6. `.pi/mcp.json`
7. `.pi/mcp-adapter.json`

`~/.agents/mcp.json` and `~/.agents/mcp/mcp.json` are not in this list: the adapter detects them but does not load them by default. Like other host configs, they load only through an explicit `imports` entry in an adapter config, and imported servers take the importing file's position in this list, below that file's own `mcpServers` entries.

Ancestor discovery is opt-in through `settings.ancestorConfigRoots` in a user-global or explicitly selected adapter config. Within a directory, adapter-owned config overrides shared config; project files override global files.

`mcporter` reads the native `${PI_CODING_AGENT_DIR}/mcp.json` and `.pi/mcp.json` server entries and translates supported Pi fields. In native `mcp.json`, `enabled: false` is translated to the adapter's `disabled: true`; native `exposure` and `toolExposure` are also translated to the corresponding adapter controls. By contrast, `disabled: true` is the adapter-owned setting for shared `mcp.json` and `mcp-adapter.json` configuration.

Pi 1.8.0's per-server `"protocol": "2026-07-28"` key in a native `mcp.json` is not translated by the default adapter (the adapter version pinned in [`config/default-extensions.json`](../config/default-extensions.json) lists it as ignored), so it does not force the stateless revision through the TLH gateway; the adapter negotiates through its own `protocolVersion`.

Existing adapter-specific fields in a native `mcp.json` are ignored rather than migrated. Explicitly relocate or merge those fields into the corresponding `${PI_CODING_AGENT_DIR}/mcp-adapter.json` or `.pi/mcp-adapter.json`; `mcporter` does not rewrite native Pi files, automatically migrate their fields, or write user files on their behalf. Top-level adapter `settings`, `imports`, and plugin configuration likewise belong in `mcp-adapter.json`.

The adapter expects a top-level `mcpServers` object. Minimal examples:

```json
{
  "mcpServers": {
    "chrome-devtools": {
      "command": "npx",
      "args": ["-y", "chrome-devtools-mcp@latest"]
    },
    "example-remote": {
      "url": "https://example.com/mcp",
      "auth": "oauth"
    }
  }
}
```

For stdio servers, use `command` plus `args`. For HTTP servers, use `url`; add `auth: "oauth"` when the server uses OAuth, then run `/mcp-auth <server>` to finish login. Upstream also supports `${VAR}` and `$env:VAR` interpolation (`${VAR:-default}` uses the default when `VAR` is unset) in fields such as `env`, `headers`, `cwd`, and `bearerToken`.

## Guarded rollout and migration

The bundled default remains the `mcporter` pin in `config/default-extensions.json`. That manifest pin is a choice for a fresh component, not proof that an existing profile or any project config is safe to reinterpret. A profile that already selects a pre-v5 adapter, an unresolved/custom/ambiguous selection, or conflicting installed metadata is held rather than silently advanced. `--force`, `--yes`, and an update fallback do not override that hold. Four exceptions apply; `scripts/lib/mcp-adapter-cutover.mts` and `scripts/lib/mcp-adapter-repair.mts` own the exact rules:

- **Legacy floor.** A held profile whose single adapter entry is a TLH-managed exact `@diegopetrucci/pi-mcp-adapter` pin older than `MCP_ADAPTER_LEGACY_PIN_FLOOR` is moved by install and full `tlh update` to that last pre-v5 release. Ranges, unpinned, object, replacement-identity, opted-out, and multiple-entry selections are untouched.
- **Cache repair.** Install and full `tlh update` reinstall the profile npm cache when the single plain adapter entry is a TLH-managed exact native pin equal to the manifest pin and the installed adapter is older, including a pre-v5 install. Settings are not rewritten, and it never downgrades or touches pre-v5, unmanaged, object/filtered, replacement, git, range, or multi-entry pins.
- **Older v5 pin.** When a single plain, TLH-managed, exact adapter pin and the installed adapter differ, both are v5 or later, and neither is newer than the manifest pin (typically after restoring an older `settings.json`), install and full `tlh update` move the pin to the manifest version and reinstall an older install. Opted-out and filtered selections are untouched.
- **Automatic v5 cutover** (below), which supersedes the hold for the narrow profile shape it describes.

### Automatic installer cutover

Install and full `tlh update` move a held profile to the manifest v5 pin only when **all** of these hold:

- the profile has exactly one adapter entry, a plain string exact pin of the canonical `@diegopetrucci/pi-mcp-adapter` package that TLH manages, declared below 3.0.0 (a floor-rewritten pin counts; installed metadata, if present, must be valid and non-conflicting, except for the predicted legacy-floor rewrite);
- neither `${PI_CODING_AGENT_DIR}/mcp.json` nor `${PI_CODING_AGENT_DIR}/mcp-adapter.json` exists (any entry at either path, even empty or dangling, counts as present);
- the profile is not opted out of the adapter, the profile project layer does not hold, TLH's npm root is safe, offline mode is off, and `--no-settings` is not used;
- the durable opt-out below is not set.

TLH backs up `settings.json` (the normal `settings.json.backup-*` mechanism), writes the pin, runs the isolated `pi install`, then verifies both the on-disk pin and the installed version. If any step fails, the installer restores the previous pin only when `settings.json` is still exactly the file TLH wrote (same bytes and same file), keeps the backup, prints the observed state and recovery commands, and exits nonzero. If `settings.json` changes after TLH's last check but before the write, or stays locked by a running tlh session, the cutover is skipped with a notice: in those pre-write cases nothing is written, `pi install` is not run, and the profile keeps its current pin until you re-run `tlh update` (see [Concurrent settings writes](install.md#concurrent-settings-writes)). A failure after the write takes the restore-or-report path above instead; a forward write whose outcome cannot be confirmed is reported with recovery steps and is not restored automatically. `--dry-run` only reports what would change.

Not migrated automatically, and left held:

- a profile with a global `mcp.json` or `mcp-adapter.json`: the installer prints a notice to run the `tlh defaults migrate-mcp` preview below, only when that global config file is the sole remaining blocker;
- unmanaged, custom, range, object/filtered, multi-entry, and 3.x–4.x selections.

**Stay on the legacy adapter.** Set `"tlh": { "mcpAdapter": { "stayOnLegacy": true } }` in the isolated `settings.json` to opt out durably. Any value other than `false` or absent, and a non-object `tlh.mcpAdapter`, also opts out; only `false` or no key allows the cutover. It stops only the automatic cutover; `tlh defaults migrate-mcp` is unaffected.

**After the cutover**, the installer prints a review reminder. You need to:

- Rename or merge project and parent-folder `.pi/mcp.json` files that hold adapter-only fields (`settings`, `imports`, `claudePlugins`, `mcp-servers`, or per-server fields such as `disabled` or `excludeTools`) into `.pi/mcp-adapter.json`. The v5 adapter ignores those fields in a native `.pi/mcp.json`, so an unrenamed file can silently lose settings such as `disabled`/`excludeTools`. See [Doctor coverage](#doctor-coverage) for the diagnostic.
- Project MCP servers need no separate approval; trusting the project directory is the only gate.
- Set `settings.scriptMode` in an adapter config if you rely on `mcpScript`; it is off by default.
- Restart any running tlh sessions.

For a legacy profile the automatic cutover does not take (for example one with a populated global config), use the migration command as a transaction. It only reads configs and isolated-profile settings; it does not connect to an MCP server, call a provider, access an OAuth/keyring store, or install a package:

```sh
# Preview only; repeat --project for each project you have selected.
tlh defaults migrate-mcp --project /path/to/project

# Apply only after reviewing the preview and accepting its limits.
tlh defaults migrate-mcp --project /path/to/project \
  --apply --acknowledge-unverified-mcp-configs
```

Preview is the default and makes no writes. Apply requires **both** `--apply` and `--acknowledge-unverified-mcp-configs`; `--preview`/`--dry-run`, `--force`, and `--yes` never substitute for that acknowledgement. The acknowledgement is deliberately explicit because the command cannot verify every project or every loader mode. Refused files stay unchanged and need manual review; do not work around a refusal by renaming the original or by adding an unreviewed import.

### What the automatic lane does

The supported legacy lane is intentionally narrow:

- A non-empty global `${PI_CODING_AGENT_DIR}/mcp.json` can be copied to its sibling `${PI_CODING_AGENT_DIR}/mcp-adapter.json`.
- A non-empty selected project's `.pi/mcp.json` can be copied to `.pi/mcp-adapter.json`.
- The selected profile/project must positively identify one managed pre-v5 adapter selection, and all selected inputs must pass the ownership, regular-file, access, alias, and race checks. A missing target or an exact byte-identical target is safe; a different existing target is a refusal.
- JSONC comments and trailing commas are accepted for the narrow validation pass, but the copy preserves the original bytes, comments, ordering, and file mode. Native/shared originals are never rewritten, renamed, or deleted.
- The owned profile pin is changed to the manifest's pinned version only after the copies are committed. With no files to copy, an eligible profile's pin still moves, and the command refuses with `race-detected` if a planned-absent global or selected-project config path appears before commit. Existing settings are backed up using TLH's normal `settings.json.backup-*` mechanism. If a transaction cannot verify rollback, it retains required copies and reports the residual state instead of claiming success.

The command does not merge or translate fields. It refuses native policy fields, imports, `claudePlugins`, alternate `mcp-servers` containers, ambiguous ownership, BOM/malformed/non-object files, simultaneous `command` and `url`, object-valued authentication, unsafe aliases, and other unsupported shapes. Review adapter-specific `settings`, imports, server approval/direct-tool policy, lifecycle or `mcpScript` behavior, project trust/headless behavior, exclusive-mode behavior, OAuth/credential-store behavior, and leftover native notices manually. The adapter's normal native-file translation is separate from this migration and is not activated by copying a file.

### Project selection and traversal limits

Without `--project`, only the global pair is considered. Each `--project DIR` selects that directory explicitly. The command walks lexical ancestors only to detect existing `.pi/mcp.json` files and report them as `ancestor-manual-only`; discovered ancestors are never copied or pinned automatically. It does not recursively scan the filesystem, visit sibling/unrelated projects, enable project trust, or infer an exclusive configuration from an unvisited directory. If an ancestor is intended to migrate, select that directory explicitly and review its independent settings and ownership checks.

`.agents` is not an MCP ownership signal in this rollout. It is detection-only context for forks or integrations that choose to inspect it; TLH does not recursively import, trust, rename, or migrate `.agents` files. A fork adding `.agents` behavior must opt in explicitly and retain its own review/acknowledgement boundary; that fork behavior is not enabled by the TLH command.

`migrate-mcp` refuses (`unsafe-path`) any selected profile directory (derived from `--settings`) or project directory (`--project DIR`) whose path passes through a symbolic link, including macOS system links such as `/tmp` → `/private/tmp` and `/var` → `/private/var`; pass a resolved path to work around this, e.g. `--project "$(realpath DIR)"` or `--settings "$(realpath SETTINGS_PATH)"`.

### Package refresh and cold-start limits

The migration commits configuration before refreshing the package cache. Run a normal full `tlh update` after successful apply. Pi's npm resource resolver can install missing packages and reconcile versions outside the configured range, but TLH's launch guard refuses conflicting cached metadata for a native exact pin before that resolver runs. `tlh update --extensions` skips exact npm pins and is not a cache-repair substitute.

Pi retains distinct warm-cache and cold-cache paths. TLH's launch guard refuses unsafe or unverified selections; a compatible warm legacy launch may continue until explicitly migrated. The guard covers the selected profile/current project boundary, not live MCP connectivity, every project, or direct manual invocations of the upstream runtime/package manager. It is therefore not a provider, keyring, production, or universal loader-equivalence proof.

A real install or update that finishes with profile settings the guard would refuse reports how to fix them and exits nonzero instead of saying TLH is ready. `--no-settings` and `--no-wrapper` skip this check.

### Rollback

To roll back an automatic cutover or an applied migration, stop using it, inspect the TLH-created `settings.json.backup-*`, and restore the backed-up profile settings (or explicitly set that isolated profile's adapter entry back to `npm:@diegopetrucci/pi-mcp-adapter@2.36.0` while preserving unrelated settings). Also set `tlh.mcpAdapter.stayOnLegacy: true` (see [Automatic installer cutover](#automatic-installer-cutover)); otherwise the next install or `tlh update` moves an eligible profile to v5 again. Then restart/reload and refresh the profile through the normal update path. Copies left in `mcp-adapter.json` are inert to the `2.36.0` adapter; do not delete native originals as part of rollback. If a failed transaction retained copies or backups, inspect them before retrying.

Do not roll back an existing v5 profile by changing only the packaged manifest to `2.36.0`: a manifest-only downgrade can make a future merge overwrite an explicitly selected v5 profile. An explicit profile pin or the backed-up settings must establish ownership first. A manifest change is only a separate decision for future fresh installs/updates, and must not be presented as a silent downgrade of profiles already on v5.

## Doctor coverage

`tlh doctor` remains read-only. It recognizes the native `mcp.json` files and the adapter-owned global/project `mcp-adapter.json` files, counts valid/invalid files using strict JSON without printing their contents, and reports a sanitized `MCP adapter cutover` state such as the held reason plus numeric selected, installed (or missing/invalid metadata), and target versions, with a ``run `tlh update` to repair`` hint when a stale managed native install or older v5 pin is repairable by a normal update. When the profile is on native v5 and the current project has a `.pi/mcp.json` that looks like legacy adapter format, it also reports a `project MCP config format` WARN naming only fixed field names and counts (never server names or contents), with a rename or manual-merge hint; this is a diagnosis, not proof, and covers only the current project, using the effective project selection (profile plus project settings). The rename hint is the no-clobber `mv -n .pi/mcp.json .pi/mcp-adapter.json`; it is replaced by manual-merge guidance when any entry (including a dangling symlink) already exists at `.pi/mcp-adapter.json`, and by review-and-split guidance when the file mixes Pi-native and adapter-only fields across servers or within a single server (Pi-native policy keys `exposure`, `toolExposure`, `enabled`, `timeout` alongside adapter-only keys). The installed/selected summary is profile-level; the hint additionally requires the profile's project layer (`<agentDir>/.pi/settings.json`) not to hold, and is hidden when `PI_OFFLINE` enables offline mode. JSONC comments and trailing commas that a loader may accept can therefore be counted as invalid and reported as a warning; this is not actual-loader verification. The cutover summary evaluates isolated profile settings only; it does not apply project package overrides and is not a launch-safety verdict. It does not print server names, URLs, credentials, tokens, package sources, or config payloads, and it does not repair, reconnect, install, or call a provider. Doctor's current-project view is bounded; it is not an audit of unvisited projects or ancestor configs.

## OAuth and direct tools

For OAuth-backed servers, configure an HTTP `url` for the server and then run `/mcp-auth <server>` to finish login.

`directTools` is opt-in. It exposes individual MCP tools directly instead of going through the proxy `mcp` tool, but it is more token-expensive and may need cache warm-up or a manual `/mcp reconnect <server>` before the direct tool list is ready.

## Built-in MCP compatibility

Pi includes a built-in `mcp` extension (`builtin:mcp`) that also registers the `/mcp` command. TLH's packaged settings defaults persist `-builtin:mcp` in the isolated profile before the bundled `mcporter` adapter loads. This keeps the adapter as the sole `/mcp` owner and prevents Pi's built-in-extension replacement warning; the warning should not appear in a normal TLH session.

This is temporary compatibility behavior while `mcporter` owns `/mcp`. Install/update adds the exclusion only when `mcporter` is present and enabled in the bundled default-extension manifest. When TLH inserts it, the isolated settings record `tlh.builtinMcpExclusionManaged: true` as ownership evidence. A pre-existing exclusion without that marker is user-owned: TLH preserves it during opt-out and does not claim it when the adapter is enabled. Disabling `mcporter`, opting it out by package filter, or removing it from the manifest removes only a TLH-managed exclusion and clears the marker; unrelated extension settings remain unchanged.

Keep the adapter enabled — it is the intended TLH MCP integration. To switch to native MCP, run `tlh defaults disable mcporter`; Pi's built-in `builtin:mcp` will load on next session start without a warning only if no `-builtin:mcp` exclusion remains in the isolated settings. TLH removes only a TLH-managed exclusion; a preserved user-owned exclusion continues to prevent native MCP from loading. If TLH migrates away from `mcporter`, that migration must explicitly remove any TLH-managed `-builtin:mcp` entry and its ownership marker while preserving unmarked user exclusions. Tracking upstream `builtin:mcp` progress is recorded in [#705](https://github.com/diegopetrucci/the-last-harness/issues/705), but that native migration is a non-goal of the per-agent gateway contract.

If `mcporter` is disabled and native `builtin:mcp` loads, this provides core MCP connectivity without TLH's adapter-specific features (status-bar footer, proxy `mcp` tool). In particular, the packaged agents' generic proxy-gateway contract is lost while the adapter is disabled; enabling the native extension does not recreate that contract. Direct `mcp:*` child tools remain filtered out.

## Pin updates

The manifest value is a packaged default for future TLH install/update merges. Changing this manifest pin does not replace the package or rewrite configuration in an already-running profile; an existing session keeps its current adapter until that profile is updated and restarted/reloaded as appropriate.

If a future release intentionally changes the packaged default, that is a separate release decision. Updating the manifest alone is not a rollback for an existing profile: use the backed-up settings or an explicit profile pin as described in [Rollback](#rollback), and keep the no-silent-downgrade rule for profiles already on v5.

## Rollback and re-enable

To undo an adapter opt-out and restore the packaged generic `mcp` gateway, re-enable the bundled adapter and restart or reload TLH:

```sh
tlh defaults enable mcporter
```

This restores the adapter-specific proxy gateway and footer behavior; it does not migrate the profile to native MCP or change the child direct-tool safety sentinel. If the adapter is also disabled by a package filter on its package entry in the isolated settings, `tlh defaults enable mcporter` leaves that user-owned entry unchanged and prints a warning; edit or remove the package filter on that entry to load the adapter.

## Opt out

If you do not want TLH to manage the bundled adapter for that isolated profile:

```sh
tlh defaults disable mcporter   # opt out; reload uses native MCP without TLH's proxy gateway
tlh defaults enable mcporter    # re-enable the TLH gateway
```
