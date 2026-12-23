# MCP

TLH uses Pi's built-in MCP support. Pi connects to the servers in its `mcp.json` files and exposes their tools to the model. TLH adds a bundled loader for the root `.mcp.json`, wires its agents to MCP through `codemode`, and runs a one-time [migration](#migrating-from-the-mcp-adapter) from the retired MCP adapter. This page owns TLH's MCP behavior; Pi's own reference is [Pi MCP docs (v1.11.0)](https://github.com/earendil-works/pi/blob/v1.11.0/packages/coding-agent/docs/mcp.md).

Common commands, all from Pi:

- `/mcp` — list servers, inspect tools, reconnect, change exposure, enable or disable a server.
- `/mcp login <server>` and `/mcp logout <server>` — OAuth sign-in and sign-out.
- `/reload` — apply configuration changes made outside the session.

## Configuration

| File                            | Scope                                  | Loaded by                                                  |
| ------------------------------- | -------------------------------------- | ---------------------------------------------------------- |
| `<agent-dir>/mcp.json`          | Isolated TLH profile                   | Pi (default `~/.the-last-harness/agent/mcp.json`)          |
| `.pi/mcp.json`                  | Project, trusted projects only         | Pi                                                         |
| `.mcp.json` in the project root | Project, shared with other MCP clients | `pi-project-mcp-json` 0.1.8 (non-critical bundled default) |

Server entries use the usual `mcpServers` object; see Pi's docs for the fields. Pi reads only these files: `~/.config/mcp/mcp.json`, `mcp-adapter.json`, and `~/.agents` configs are no longer loaded. A project entry replaces a profile entry with the same name.

### Root `.mcp.json`

`pi-project-mcp-json` maps root `.mcp.json` servers into Pi. It translates `disabled`, `requestTimeoutMs`, `directTools`, and `auth: "oauth"`/`false`, and ignores adapter-only fields that do not change access (`lifecycle`, `idleTimeout`, `searchKeywords`, `debug`, `trace`). It skips a server entirely when the entry has:

- `includeTools`, `excludeTools`, or `approveTools`, because Pi cannot enforce them there;
- `auth` other than `"oauth"` or `false`, or `headersHelper`;
- any unknown field, or a non-boolean `disabled`;
- a top-level `settings.approveTools` (skips every server in the file).

Define skipped servers natively in `.pi/mcp.json`. If a root `.mcp.json` server has the same name as a server in the global `<agent-dir>/mcp.json`, the global one wins. TLH never edits root `.mcp.json`, since other clients share it. Because the file is project-scoped, the loader follows Pi's project trust rules.

### Headless trust

Pi reads project `.pi/mcp.json` only in a trusted project. Headless runs (print, JSON, and RPC modes, including TLH subagents) skip it unless the project has a saved `/trust` decision or `defaultProjectTrust` is `"always"`. Run `/trust` once in an interactive session in that project.

## How agents use MCP

Every packaged agent declares `codemode`. Agents call servers from codemode scripts and look up APIs with `api()`.

- **Primary agents** also keep Pi-activated direct-exposure MCP tools active, so tools of servers with `exposure: "direct"` stay callable directly.
- **Subagents** that allow `codemode` launch with `--tools ...,codemode,mcp__*,list_mcp_resources,list_mcp_resource_templates,read_mcp_resource`. In that child, `codemode` and `deferred` servers are reachable without being declared, `direct` servers are declared by the wildcard, and `hidden` tools stay unreachable. TLH strips only entries that literally start with `mcp__` from a custom agent's `tools`; patterns such as `mcp_*` or `*__*` and `+`/`-` modifier entries are not stripped and pass through to Pi, since agent specs are trusted user config.
- **Read-only minors** are instructed to avoid mutations and to escalate uncertain side effects. This is prompt guidance, not enforcement; a server tool may still have side effects.
- **`test-runner`** is the intentional unrestricted exception: it may run assigned MCP steps against any configured server, within its validation-ticket restrictions.
- **Validation steps.** An MCP step in a final-validation ticket is an exact `codemode` script. MCP errors resolve with `isError: true` instead of throwing, so the script must check `isError` on every result and fail the step when it is set.

### Exposure

`exposure` (per server) and `toolExposure` (per tool) are `direct`, `deferred`, `codemode`, or `hidden`. Change them with `/mcp` or in `mcp.json`; the values are described in Pi's docs.

### Known limits

- The resource tools (`list_mcp_resources`, `list_mcp_resource_templates`, `read_mcp_resource`) exist only after a resource-capable server has connected. A first script that reads resources can fail with "does not exist"; retry after the server connects.
- Every child connects every enabled server, so many subagents multiply server processes and connections.
- Pi treats an unset or empty environment variable in `${VAR}` as an error. The adapter substituted an empty string.
- OAuth refresh locking is an open upstream issue ([#10901](https://github.com/earendil-works/pi/issues/10901), [#11135](https://github.com/earendil-works/pi/issues/11135)). Parallel subagents share `mcp-auth.json` and can race on token refresh; sign in again with `/mcp login <server>` if a server reports an auth failure.

## OAuth

Remote servers that need OAuth require no credentials in `mcp.json`. Run `/mcp login <server>` (or select the server in `/mcp`). Pi stores tokens in `<agent-dir>/mcp-auth.json`. Adapter tokens are not carried over, so every OAuth server needs one sign-in after the switch.

## Migrating from the MCP adapter

Earlier TLH releases bundled an MCP adapter (`mcporter`) that provided a generic `mcp` gateway. It is retired. Install and full `tlh update` run a one-time cutover per isolated profile; [install.md](install.md#native-mcp-cutover) owns the install-side exception.

### What the cutover does

- **Marker.** It runs only while `tlh.nativeMcpCutover` is missing from `settings.json`, and writes the marker (with the detected `adapterFormat`) only after the steps below succeed, so a failed run retries. A `<agent-dir>/.tlh-native-mcp-cutover.pending.json` file records an interrupted conversion so a retry does not convert twice.
- **Adapter format.** It detects `v5`, `pre-v5`, or `unknown` from the adapter package selection (declared exact version, else the installed version). With no active adapter selection (none present, `mcporter` opted out, or disabled by a package filter such as `extensions: []`) it records `none` and converts nothing, so servers the adapter never loaded are not granted; `migrate-mcp` treats `none` like `unknown` unless `--adapter-format` is given. `PI_MCP_CONFIG_MODE=exclusive` also skips conversion.
- **Global config.** It converts the adapter's global layers into `<agent-dir>/mcp.json`, backing up an existing file as `mcp.json.backup-<timestamp>`. Servers defined only in a v5 `mcp.json` stay byte-for-byte. `~/.config/mcp/mcp.json` and `mcp-adapter.json` are never modified.
- **Adapter removal.** It removes every recognized adapter package entry (`npm:@diegopetrucci/pi-mcp-adapter`, `npm:pi-mcp-adapter`, old git spellings, string or object form), including ones you installed yourself, with the normal `settings.json.backup-*` backup. It also clears the retired `mcporter` opt-out, its provenance record, and `tlh.mcpAdapter`.
- **`-builtin:mcp`.** A TLH-marked `-builtin:mcp` exclusion (`tlh.builtinMcpExclusionManaged: true`) is withdrawn with its marker, but only once the cutover completes (a deferred run keeps it); `tlh doctor --repair` never runs the cutover, and withdraws a TLH-marked exclusion only once the cutover marker exists. A hand-added one is kept with a warning, because it disables Pi MCP; remove it from `extensions` in `settings.json`.
- **Deferred.** An unreadable MCP config layer, or a symlinked or non-regular `<agent-dir>/mcp.json`, defers the whole cutover with a warning (adapter kept, no marker) until you fix the file. An unknown or `none` format, or exclusive mode, converts nothing, but still removes the adapter and writes the marker.
- **Summary.** It prints a count-only summary (never server names, URLs, or values), even with `--quiet`.
- **Re-added adapter.** After the marker exists, an adapter package you add again is kept, but it replaces Pi MCP and agents lose MCP access. `tlh doctor` and `tlh update` warn; remove it with `tlh remove <package source>`.

### Conversion rules

The converter reproduces the adapter's global precedence, then writes Pi-native entries. It never widens access: anything it cannot express exactly is disabled (`enabled: false`) and reported instead of dropped.

| Adapter field                                                                           | Native result                                                           |
| --------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| `disabled: true`                                                                        | `enabled: false`                                                        |
| `directTools` `true` / `"search"` / array                                               | `exposure: "direct"` / `"deferred"` / per-tool `toolExposure: "direct"` |
| `excludeTools`                                                                          | `toolExposure` `hidden` entries                                         |
| `includeTools`                                                                          | `toolExposure` `{"*": "hidden", <tool>: <server exposure>}`             |
| `requestTimeoutMs`                                                                      | `timeout` in seconds                                                    |
| `protocolVersion: "2026-07-28"`                                                         | `protocol`; other values dropped                                        |
| `auth: "oauth"` or `false`                                                              | omitted (Pi infers OAuth)                                               |
| `auth: {provider}`                                                                      | kept (global config only)                                               |
| `bearerToken`, `bearerTokenEnv`, `auth: "bearer"`                                       | `headers.Authorization`, only when expressible exactly                  |
| `${VAR}`, `$env:VAR`, `{env:VAR}`, `!command` in `env`, `headers`, `oauth.clientSecret` | Pi syntax (`${VAR}`, `!command`, `$$`, `$!`) when semantics match       |
| `literalEnv`                                                                            | `$`-escaped into `env`                                                  |

Disabled for safety, with a report entry:

- `approveTools` other than `false` or `[]`, including a top-level `settings.approveTools` (it disables every server, even ones kept verbatim);
- `inheritEnv: false`, because Pi servers would inherit more of the environment;
- `excludeTools` that Pi's patterns cannot express (adapter `?` wildcards, prefixed names, aliases). Patterns that can only be over-approximated hide more, never fewer, tools.

Omitted, with a report entry:

- servers with variables in `args`, `url`, or `cwd` (the adapter interpolated them; Pi does not), `${VAR:-default}`, or command-based bearer tokens;
- `socket` transport and `type: sse` servers;
- server names Pi rejects, or that collide after Pi's `-`/`_` normalization.

Dropped fields, reported by field name only: `bearerTokenStore`, `requestHeadersCommand`, `caFile`, `httpTransport`, unsupported `oauth` subfields, `lifecycle`, `idleTimeout`, `toolPrefix`, `searchKeywords`, `exposeResources`, `tasks`, `trace`, `debug`. Adapter-only top-level keys (`settings`, `imports`, `claudePlugins`, `mcp-servers`) are dropped from the output; `imports` are reported by kind only and other apps' config files are never read. The report also counts HTTP servers that likely need a new sign-in. `$schema` and `autoEnableCodemode` are kept.

### Custom agents and `agentOverrides`

Custom agents and `subagents.agentOverrides` that call MCP should list `codemode` in `tools`. A legacy `mcp` entry is treated as `codemode`, so TLH appends the native MCP entries as usual, and legacy `mcp:server/tool` entries are dropped. A child with no `tools` list gets Pi's default MCP behavior: direct-exposure tools are declared and Pi auto-enables codemode.

### Project configs: `tlh defaults migrate-mcp`

The cutover converts only global config. Convert a project's adapter layers (`.pi/mcp-adapter.json`, and adapter-format `.pi/mcp.json` for pre-v5 profiles) into native `.pi/mcp.json` with:

```sh
tlh defaults migrate-mcp --project /path/to/project            # preview, writes nothing
tlh defaults migrate-mcp --project /path/to/project --apply    # back up, then write
```

`--project` is repeatable; `--adapter-format v5|pre-v5` overrides the format recorded by the cutover (without either, the command only previews and says the format is unknown). Apply backs up `.pi/mcp.json` and writes atomically with the file mode preserved. It never edits root `.mcp.json` or `.pi/mcp-adapter.json`; changes needed there are printed as manual steps. Project files cannot carry `auth: {provider}`, so such servers are reported, not written. A project entry without `command`/`url`/`type` that names a server in `<agent-dir>/mcp.json` becomes a transport-less Pi override (only `enabled`, `exposure`, `toolExposure`; the user-level definition, env, headers, and auth are never copied). `disabled` becomes `enabled: false`, and `excludeTools` (exact names and `*` patterns) and `includeTools` (exact names only) become a `toolExposure` computed from the user-level entry plus any existing override, so excluded tools are hidden and everything else keeps its exposure. `approveTools`, other changed fields, and selectors Pi cannot express disable the server with a count-only report, and a server that is already disabled is never re-enabled. `directTools` is not carried over (it is an exposure preference): set `exposure` in `.pi/mcp.json` or with `/mcp`. Entries for servers that neither the user-level file nor root `.mcp.json` defines stay omitted and are listed as a manual step. Pi ignores project overrides in untrusted projects, like all of `.pi/mcp.json` (see the headless trust note above). Symlinked or non-regular targets are refused, and the removed `--acknowledge-unverified-mcp-configs` flag fails with a message. With several `--project` values, a write failure partway leaves earlier projects converted. Command syntax: [commands.md](commands.md#managing-bundled-extensions).

### Doctor checks

`tlh doctor` is read-only and count-only. Its MCP section reports:

- an adapter package present after the cutover marker (WARN);
- an unmarked `-builtin:mcp` (WARN), or a TLH-marked one that `tlh update` will withdraw;
- leftover adapter-only global config: `mcp-adapter.json`, `~/.config/mcp/mcp.json`, adapter-only keys in `<agent-dir>/mcp.json`, with import kinds (INFO, or WARN when imports are configured);
- in the current project: `.pi/mcp-adapter.json` or adapter-only fields in `.pi/mcp.json` (WARN, with the `migrate-mcp --project` hint), root `.mcp.json` servers that `pi-project-mcp-json` still skips (WARN, counts by reason), and root `.mcp.json` names that collide with global servers (INFO);
- project `.pi/mcp.json` in an untrusted or undecided project (INFO about headless runs).

## Accepted losses

- The footer no longer shows an MCP server count or retained-context estimate; Pi has no native status API. `/tokens` counts native MCP and `codemode` calls.
- The adapter's `mcp` gateway, lazy lifecycle and idle timeouts, `toolPrefix`, `searchKeywords`, `exposeResources`, imports from other clients, `~/.config/mcp/mcp.json`, ancestor config discovery, and `mcp-adapter.json` are gone. Nested MCP calls inside `codemode` are counted but not token-estimated.
- Servers using SSE or sockets, adapter bearer-token stores or header commands, and `${VAR}` in `args`/`url`/`cwd` need native replacements.

## Undo

There is no switch to stay on the adapter. To go back, reinstall the previous TLH release tag (see [install.md](install.md)), then restore the backups the cutover printed: the `settings.json.backup-*` file over the isolated `settings.json`, and `mcp.json.backup-*` over `<agent-dir>/mcp.json`. Remove `tlh.nativeMcpCutover` from the restored settings only if you want the cutover to run again. The source files under `~/.config/mcp/` and `mcp-adapter.json` were never modified.
