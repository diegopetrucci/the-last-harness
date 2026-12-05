# TLH slash commands

This document lists slash commands available in an interactive TLH session, grouped by origin.

Type any command name with a leading `/` in the TLH TUI to trigger it. Autocomplete surfaces most commands as you type; a small set of upstream and bundled commands is hidden from autocomplete but remains triggerable by typing — see [Hidden autocomplete commands](#hidden-autocomplete-commands) below.

On interactive startup, TLH may also show one quiet hand-curated random tip line for that process launch. Those tips are just lightweight discovery hints for real TLH commands and workflow affordances; they are launch-scoped and not LLM-generated.

> **Note:** autocomplete hiding is not an execution block. Any command listed under [Hidden autocomplete commands](#hidden-autocomplete-commands) can still be run by typing it in full.

---

## Upstream Pi built-ins

These commands are provided by the upstream Pi runtime. They are available in every TLH session unless noted otherwise.

| Command          | Description                                                                                                                                                                                               |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/changelog`     | Show upstream Pi changelog entries — **hidden from TLH autocomplete**; use `/tlh-changelog` for TLH release notes                                                                                         |
| `/clone`         | Duplicate the current session at the current position                                                                                                                                                     |
| `/compact`       | Manually compact the session context                                                                                                                                                                      |
| `/copy`          | Copy the last agent message to the clipboard                                                                                                                                                              |
| `/export`        | Export the session (HTML by default; pass a `.html` or `.jsonl` path to specify format)                                                                                                                   |
| `/fork`          | Create a new fork from a previous user message                                                                                                                                                            |
| `/hotkeys`       | Show all keyboard shortcuts                                                                                                                                                                               |
| `/import`        | Import and resume a session from a JSONL file — **hidden from TLH autocomplete**                                                                                                                          |
| `/login`         | Configure provider authentication                                                                                                                                                                         |
| `/logout`        | Remove provider authentication                                                                                                                                                                            |
| `/model`         | Select the active model (opens the native selector; Enter is session-only and the save key (Ctrl+S by default, `app.models.save`) saves the default; see [model picker](#model-picker))    |
| `/name`          | Set the session display name                                                                                                                                                                              |
| `/new`           | Start a new session                                                                                                                                                                                       |
| `/quit`          | Quit the TLH TUI                                                                                                                                                                                          |
| `/reload`        | Reload keybindings, extensions, skills, prompts, and themes; prompt-only experiment flags keep their per-turn behavior, while next-session observer activation remains bound to this conversation session |
| `/resume`        | Resume a different session                                                                                                                                                                                |
| `/scoped-models` | Enable or disable models for Ctrl+P cycling — **hidden from TLH autocomplete**                                                                                                                            |
| `/session`       | Show session info and stats                                                                                                                                                                               |
| `/settings`      | Open the settings menu                                                                                                                                                                                    |
| `/share`         | Share the session as a secret GitHub gist                                                                                                                                                                 |
| `/thinking`      | Select the model thinking level with Pi's native picker and controls                                                                                                                                      |
| `/tree`          | Navigate the session tree and switch branches                                                                                                                                                             |
| `/trust`         | Save the current project trust decision for future sessions                                                                                                                                               |

---

## TLH commands

These commands are registered by the TLH extension bundled with this profile.

| Command                                      | Description                                                                                                                                                                                                                     |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/effort`                                    | TLH behavioral alias for Pi's native thinking-level picker                                                                                                                                                                      |
| `/experimental`                              | Open the TLH experimental-feature picker in TUI, or list/change TLH experimental features via typed subcommands (`session-mirror-observer` and `no-developer` are currently registered)                                                  |
| `/session-mirror-observer`                   | Show bounded aggregate observer status, or request a deferred snapshot with `status`/`snapshot`                                                                                                                                 |
| `/tickets`                                   | Show the read-only tk-backed TLH ticket workflow details for the current repo/worktree                                                                                                                                          |
| `/switch-primary-agent`                      | Show or switch the active TLH primary agent (`architect`, `rush`, `product`, `bug-hunter`)                                                                                                                          |
| `/reconcile`                                 | Review and resolve model/effort override drift from TLH packaged defaults                                                                                                                                                       |
| `/subagent-settings`                         | Show or edit persisted TLH bundled minor-agent model and effort overrides                                                                                                                                                       |
| `/tlh-changelog`                             | Show TLH release notes from the packaged `CHANGELOG.md`                                                                                                                                                                         |
| `/tokens`                                    | Generate and open a single no-flags local HTML token-spend report for the current session                                                                                                                                       |
| `/what-consumed-my-session-limit-and-tokens` | Generate and open a local HTML session-limit usage report across all in-window TLH sessions                                                                                                                                     |
| `/toggle-context-cap`                        | Toggle the effective context-window cap for auto-compaction                                                                                                                                                                |
| `/toggle-tlh-git-attribution`                | Toggle the TLH commit attribution footer for agent-created git commits                                                                                                                                                          |
| `/usage`                                     | Show or change TLH subscription usage-limit footer preferences                                                                                                                                                                  |
| `/version`                                   | Show the installed TLH version and the upstream Pi runtime version                                                                                                                                                              |

### `/thinking` (native) and `/effort` (TLH alias)

`/thinking` is Pi's built-in command. TLH does not register, route, or intercept it. `/effort` is the TLH behavioral alias: it uses the pinned Pi runtime's exported `ThinkingSelectorComponent` and the current model's native supported thinking levels.

With no level argument in the interactive TUI, both commands use the native picker and visibly show the same controls:

- **Enter** applies the selected level to this session only.
- **Ctrl+S** applies the selected level and saves it for future sessions. Pi owns this write for `/thinking`, which saves the global `defaultThinkingLevel`. `/effort` uses TLH's guarded isolated-profile settings path, which backs up changed settings, preserves unknown fields, and reports a session-only fallback if saving fails. With an active primary and `tlh.primaryAgent.applyThinking` not `false`, `/effort` saves `tlh.primaryAgent.effortOverrides.<primary>` for that primary only, and removes the key only when the level equals what the primary would fall back to (`defaultThinkingLevel` when set, else its packaged effort for the current provider); any other level is written as an override. Otherwise it saves `defaultThinkingLevel`. The picker's default marker shows the primary's override, then `defaultThinkingLevel`.
- **Esc** closes the picker without changing the active level or persistent default.

Typed `/thinking <level>` and `/effort <level>` values, plus native thinking cycles/shortcuts, are session-only. The picker and typed commands use levels supported by the active model. For an enabled primary, TLH retains explicit choices through later turns and session-tree reapplication while that primary remains selected; a model switch clamps retained intent to a supported level. A new session or explicit primary-agent mode change clears session-only state, then uses the per-primary override, then the persisted `defaultThinkingLevel` (a fallback below per-primary overrides), then the provider-aware packaged default. To undo a saved effort, delete the `effortOverrides.<primary>` key, re-save a level with `/effort`, or use `/reconcile` Reset.

### Model picker

In the interactive TUI, `/model` without an exact argument and the default `Ctrl+L` shortcut open Pi's native model picker. TLH does not add a second model-scope prompt. The picker visibly offers these actions:

- **Enter** changes the active model for this session only. It does not write the isolated profile default or a TLH primary override. For an active primary, TLH retains the session choice across turns and session-tree reapplication, then clears it at a new session or explicit primary-agent mode change.
- **Ctrl+S** (default `app.models.save` keybinding) selects the model and saves it as the isolated-profile default for future sessions. For an active, overrideable primary, TLH creates or updates `tlh.primaryAgent.modelOverrides.<primary>` when the model differs from its packaged default, or clears that override when the packaged default is selected. OpenRouter selections always create or update the active primary override because OpenRouter has no packaged primary model.
- **Esc/Ctrl+C** (default `tui.select.cancel` keybinding) cancels the picker without changing the active model or writing settings.

Typed `/model <exact-name>` and model cycling are session-only and never create or edit a TLH per-primary override. To undo a persistent choice, choose the desired model through the picker and press Ctrl+S; for an active primary, `/switch-primary-agent model reset` clears its persisted override and attempts to reapply its packaged default, subject to `tlh.primaryAgent.applyModel`. Explicit `--model` and `--thinking` launch flags are session-only choices for the launch session, winning over persisted primary-agent overrides and packaged defaults; they are cleared on `/new`, `/reload`, or an explicit primary-agent mode change. How TLH observes persisted selections is described in [model selection](models.md#model-selection).

### `/experimental`

`/experimental` currently registers `session-mirror-observer` and `no-developer`. In the interactive TLH TUI, running `/experimental` with no arguments opens a picker that shows current feature state and lets you toggle flags; outside the TUI it falls back to the status list. Typed subcommands remain available: `/experimental list`, `/experimental status [feature]`, `/experimental enable <feature>`, `/experimental disable <feature>`, and `/experimental toggle <feature>`. The bundled `contrarian` subagent is not part of the `/experimental` toggle surface. Project custom subagents use the exact direct Git-root `.tlh/agents/custom/<UPPERCASE-SLUG>.md` path and persisted project trust rather than an `/experimental` flag; see [custom-subagents.md](custom-subagents.md). Stale values in `tlh.experimental.enabledFeatures` are inert and do not re-enable retired behavior; users do not need to edit them, and enabling or disabling the current feature preserves unrelated values.

`session-mirror-observer` is disabled by default and has no flag on a fresh profile. It is opt-in only for the next conversation session: use `/experimental enable session-mirror-observer`, `/experimental status session-mirror-observer`, `/session-mirror-observer status`, and `/experimental disable session-mirror-observer`. Enabling or toggling it tells the next session to mirror bounded TLH session state to a paired iPhone companion; that paired companion can submit bounded plain-text user-message replies while the feature is active. The preference is preserved in the isolated TLH profile alongside unrelated settings, and no companion is automatically installed or paired. Disabling also takes effect on the next session: a currently enabled session retains its activation until a new session, so this is not immediate revocation. `/reload` keeps the current conversation session's activation snapshot; `/new`, `/resume`, and `/fork` recapture it. `/session-mirror-observer snapshot` is explicitly deferred and nonblocking. When enabled, the observer captures bounded in-process source data and, when the installed local companion is present, attempts one bounded fail-open Unix-socket publication; a successful bridge connection remains open until observer/session shutdown and carries no durable transcript storage. If a complete snapshot exceeds protocol bounds, fallback publishes only the newest bounded section of the active branch, replacing over-bound entries or compactions outside the window with unsupported placeholders; it never truncates completed text or fabricates compaction summaries. The local bridge is a same-user trust boundary only: its Unix socket is not encrypted and provides no cross-user or cryptographic confidentiality or same-UID peer authentication/authorization. A missing, unsafe, unavailable, or timed-out bridge never blocks the agent. This does **not** prove helper recovery, cross-process backpressure, Mac/iOS behavior, notifications, or server behavior. The `/session-mirror-observer` status remains aggregate-only and omits transcript text, paths, session/entry IDs, source metadata, provider/tool details, arbitrary errors, and exact unbounded timings.

### Ticket-free Architect mode

`no-developer` is an opt-in, default-off experiment for a ticket-free Architect workflow. Enable it with `/experimental enable no-developer`, inspect it with `/experimental status no-developer`, `/experimental list`, or the picker, and undo the preference with `/experimental disable no-developer` (or `/experimental toggle no-developer`). The preference is stored in the active isolated TLH profile's `settings.json`; TLH preserves unrelated settings, packaged definitions, and the normal `tk` installation.

Enabling or disabling changes the captured policy at the next session start, including `/reload`; it does not cancel existing developer runs or change the current session's captured policy. Switching primary roles does not recapture this policy: the ticket-free prompt is used only when an enabled Architect is selected in a session that captured `no-developer`. To undo an active session's policy, disable the feature and then start a session (or run `/reload`) before relying on normal behavior.

The feature removes only the exact bundled `developer` from the allowed minor-agent roster and blocks new bundled-developer dispatches. Other bundled roles remain available, and an explicitly requested trusted project `embedded.<slug>` agent remains an authorized exception; this feature does not remove or rewrite project-agent definitions. Existing bundled-developer runs are retained rather than cancelled. While the captured policy is active, resume and steer of retained bundled-developer runs are blocked; disable `no-developer` and start/reload a session with the normal policy before recovering one.

Under the captured policy, the enabled Architect presents one concise in-conversation plan and proceeds only after the user replies with the exact word `approved`; material scope changes require renewed agreement. The Architect implements the agreed work directly in bounded steps, runs local checks, and may use independent read-only research, execution-only validation, or review. The ticket-free test-runner requires a self-contained inline brief with an exact ordered shell/MCP command list, runs only those commands, stops on the first failure, and does not invent or reorder commands, install dependencies, edit files, or fix failures. The code-reviewer receives the agreed-scope brief plus diff; material findings are fixed directly, revalidated, and re-reviewed.

This is an experiment: speed, cost, quality, and model-context tradeoffs are unproven. Existing default-Architect workflow evals are not evidence for this ticket-free mode, and no live/provider benchmark or new telemetry claim is implied. The normal ticket-backed Architect workflow and installed `tk` integration remain unchanged.

### `/subagent-settings`

`/subagent-settings` configures persistent model and effort overrides for the bundled TLH minor-agent roles (roster and runtime in [subagents.md](subagents.md)).

#### Grammar

```text
/subagent-settings
/subagent-settings status [role]
/subagent-settings set <role> [model <provider/id>] [effort <off|minimal|low|medium|high|xhigh|max>]
/subagent-settings reset <role> [model|effort]
/subagent-settings reset-all
```

With no arguments, the command opens the picker in the interactive TUI. In a non-TUI or headless context, it reports status instead. `set` requires at least one `model` or `effort` pair; the two pairs can be supplied in either order. A model must be currently available and should be written as `provider/id`; do not put an effort suffix on the model override—use the separate `effort` field. `status` shows every bundled role, or one role when supplied. `reset <role>` clears both saved fields for that role, while the field-specific forms clear only `model` or `effort`.

#### Storage and backups

Overrides are global settings stored under `subagents.agentOverrides` in the active isolated TLH profile's `settings.json`. The default profile is `~/.the-last-harness/agent/settings.json`; when `PI_CODING_AGENT_DIR` is set, the profile it names is used instead. The TLH wrapper sets this variable for the isolated profile. Writes are refused when the selected directory is the normal Pi profile or otherwise outside the isolated TLH profile, so the command will not modify normal user configuration. The user-facing `effort` field is stored as the runtime's `thinking` field.

TLH preserves unrelated settings and per-role keys. When a write replaces existing settings content, it first creates a collision-safe `settings.json.bak-*` backup (the notification shows the exact backup path); a new settings file with no previous content has no backup to report. To roll back a whole settings change, restore the desired backup over the active profile's `settings.json`, for example:

```sh
cp /path/to/settings.json.bak-<timestamp> /path/to/settings.json
```

Use the path shown by TLH, or substitute the directory selected by `PI_CODING_AGENT_DIR` for the default path above.

#### Dispatch precedence and warnings

For each subagent dispatch, the effective choices are resolved from highest to lowest precedence:

1. A direct dispatch with an explicit model that already has a recognized `:effort` suffix is left unchanged; the suffix wins over any saved effort.
2. A direct dispatch with an explicit model but no recognized suffix keeps that model. A recognized saved role effort is appended unchanged; an invalid saved value is omitted with a warning. A saved role model pin does not replace the caller's explicit model.
3. When the dispatch has no explicit model, stored `/subagent-settings` values are resolved before bundled defaults. An available stored model pin is used, and any recognized stored effort is forwarded unchanged. A stored `model: false` means inherit the current session model and then apply the stored effort. A stored effort without a model pin applies to the resolved role model.
4. With no applicable stored override, TLH uses the bundled provider-aware role defaults. Opposite-provider selection for review roles is described in [review independence](models.md#review-independence-for-code-reviewer-oracle-and-contrarian).
   A saved model pin that is no longer available is not silently replaced: TLH warns that `TLH saved minor-agent model override "<model>" is not in the available registry for <role>; forwarding the model argument to Pi for validation instead of swapping in bundled defaults. Update it with /subagent-settings set <role> model <provider/id> or clear it with /subagent-settings reset <role> model.` During dispatch, the subagents runtime uses fallback models from the role's saved `subagents.agentOverrides.<role>.fallbackModels` field or bundled agent frontmatter, together with TLH-generated provider-aware candidates. Caller-supplied `fallbackModels` are no longer accepted. Because TLH cannot observe every runtime fallback source, this warning does not claim that a dispatch will fail closed.

Recognized effort overrides are forwarded unchanged on each dispatch. This includes explicit unknown models, persisted or project saved pins absent from the registry, and registry-known models whose metadata does not advertise the requested effort. Capability metadata may produce a diagnostic such as `TLH stored minor-agent effort "<level>" is not advertised by <provider/id>; the :<level> suffix is forwarded and Pi will validate it.`, but it never filters, neutralizes, or clears that suffix. An unavailable saved pin additionally reports `TLH stored minor-agent effort "<level>" had unavailable capability metadata for saved model "<provider/id>"; the :<level> suffix is forwarded and Pi will validate it for <role>.` Only syntactically invalid stored/project effort values are omitted, with an explicit invalid-effort warning naming the accepted levels.

Generated opposite-provider fallbacks use the same `not advertised` wording with `generated fallback <provider/id>` when capability metadata is present but does not include the requested level. The subagents runtime does not perform a known-model capability gate; it forwards the exact model argument selected by the defaults layer, and Pi rejection is non-transient.

#### Provider independence and headless use

A fixed model override cannot guarantee provider independence for `code-reviewer`, `oracle`, or `contrarian`. In a UI-enabled session, TLH asks for confirmation with the warning `Provider independence is not guaranteed when a fixed model override is configured for this role.` Status output repeats that warning for a saved fixed model. In a headless or otherwise non-UI context, TLH refuses the write because it cannot show the confirmation, reporting `Cannot confirm the independence warning for <role> in this mode.`

#### Supported effort values and undo

The complete set of values accepted by `/subagent-settings set ... effort ...` is `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, and `max`. The command validates only the effort value's syntax before writing; dispatch forwards recognized values unchanged and Pi validates model support. `max` is a live value in bundled behavior too: the bundled `developer` role already configures `max` for its OpenAI default.

To undo a persistent change:

- use `/subagent-settings reset <role> model` or `reset <role> effort` to clear one field;
- use `/subagent-settings reset <role>` to clear both `model` and `thinking` for one bundled role while preserving any other keys in that role's entry;
- use `/subagent-settings reset-all` to clear only `model` and `thinking` for bundled roles. It preserves other keys on those role entries and leaves unknown/non-TLH entries under `subagents.agentOverrides` untouched; or
- restore the `settings.json.bak-*` file shown after a write by copying it back over the active `settings.json`.

The reset commands clean up empty role and override containers but do not remove unrelated settings. When diagnosing whether a saved setting took effect, `/subagents-doctor` shows first-party runtime diagnostics and `subagent({ action: "status", id: "..." })` shows active dispatch status; neither command changes these overrides.

### `/reconcile`

`/reconcile` lets you review and resolve drift between your saved model/effort overrides and TLH's current packaged defaults for the affected roles.

#### When the notice appears

At startup, TLH checks whether any packaged model or effort default has changed for a role you have overridden since you last ran `/reconcile`. When it finds changed roles it shows a one-line non-blocking notice:

```
TLH default model/effort changed for <role> — run /reconcile to review
```

The **only trigger** is TLH shipping an update that changes a packaged default for a role you have overridden. There is no periodic or scheduled reminder. An ignored notice reappears each launch until you make a decision via `/reconcile`.

When the session provider is unknown at startup, TLH defers: no comparison is performed, no baseline is written, and no notice appears until a provider is active.

Overrides that existed before baseline recording was introduced are silently backfilled on your first startup with a known provider, using the current packaged default as the baseline. The notice will fire on the next packaged-default change after that point — not for any changes that occurred before the backfill.

Acknowledgments are per-provider. A decision recorded under one provider does not suppress the notice for a different provider — switching providers means TLH treats you as not-yet-acknowledged for that provider until you run `/reconcile` under it, so a genuine later change to that provider's packaged default still notifies you.

#### Using `/reconcile` in the TUI

In an interactive TLH session, `/reconcile` opens a picker listing every affected role with both your override value and the current TLH packaged default. You can act on one role at a time or choose a bulk action for all.

For each role you have two choices:

- **Keep** — acknowledges the new TLH packaged default and preserves your override unchanged. Non-destructive: nothing is written to or cleared from your settings. Keep requires a known session provider; when no provider is identified, TLH declines and asks you to rerun `/reconcile` in a session where a provider is active.
- **Reset** — clears your stored model and effort overrides (including effort-only primary overrides, which `/reconcile` also lists) in one backed-up write, so the role resolves to TLH packaged defaults on the next dispatch. For primary agents, the packaged default is also applied to the active session immediately (subject to your `tlh.primaryAgent.applyModel` setting). Each reset is an independent write that creates a `settings.json.bak-*` backup; the notification shows the exact backup path.

**Keep is always undoable** because your override is never touched.

When resetting all, per-role failures are isolated — errors and unrecognised overrides are reported as a distinct category so a single failed clear does not abort the rest.

**Reset is also undoable**: restore the value through the native `/model` picker and press Ctrl+S to save the desired default for primary-agent overrides; use `/subagent-settings set <role> model <provider/id>` or `/subagent-settings set <role> effort <level>` for subagent overrides, or copy back the `settings.json.bak-*` backup shown in the notification.

#### Outside the TUI

In headless or non-TUI contexts, `/reconcile` prints a read-only drift summary showing all overridden roles, your values, and the current TLH packaged defaults. No state is written in this mode.

#### Packaged-default semantics

The packaged default shown is the canonical value for the active provider, resolved from TLH's own bundled agent catalog restricted to that provider's models. It is **environment-independent** — it reflects what this TLH release declares, not what models your current environment has available. A reported default may therefore name a model you cannot currently reach, and for roles that prefer an opposite-provider model (such as code-reviewer) the displayed value is a same-provider fallback rather than the exact model Reset would produce in a live dual-provider session. This does not block the decision; Keep and Reset work regardless of model availability.

#### Reconcile state

Acknowledgments are stored in the isolated TLH profile under `tlh/reconcile-state.json` (alongside `settings.json`). Each entry records the packaged defaults you acknowledged, keyed by role name and provider (`byProvider`), so a later provider switch does not inherit a prior acknowledgment. This file is written in three situations: when a correlated persisted model write creates or updates a primary override (normally the native `/model` picker Ctrl+S action, but Pi provider-auth and other programmatic `persist: true` writes are indistinguishable), via `/subagent-settings`, on startup when TLH backfills a missing baseline for a pre-existing override, and when you run `/reconcile`. Enter/session-only selections and direct session model applications do not write an override baseline. Do not edit it by hand.

### `/tickets`

`/tickets` shows the current repo/worktree's read-only ticket workflow details from `tk`: ready, blocked, in-progress, active, and total counts, followed by one in-progress detail line or an `In progress:` list when multiple tickets are in progress. Each detail includes the ticket ID and its title when available. Title sanitization and fallback rules are in [Ticket integration](integrations.md#ticket-integration).

### `/tokens`

`/tokens` takes no flags or subcommands. Run it as `/tokens` to generate one local HTML token-spend report for the current session and open it on your machine.

The report is built from sanitized session analysis only. It omits raw transcript text, raw tool arguments, and raw tool-result payloads, and TLH tells you where the private local report directory lives so you can delete it when you no longer need the report.

### `/usage` and RPC status for hosts

`/usage` shows or changes the subscription usage-limit footer preferences, including `/usage weekly`.

When TLH runs in RPC mode, it publishes the same usage segment as the TUI footer (for example `5h session 12% used, resets in 2h3m · weekly 40% used, resets in 3d 2h`) through the extension UI status key `tlh-usage`, as `ctx.ui.setStatus("tlh-usage", <text>)`. Hosts such as tlh-gui can render it as-is. The status is published at session start, after a usage refresh that changes it, on model selection, and after `/usage weekly` changes; `undefined` clears it. It applies only to Anthropic and OpenAI Codex OAuth subscription models. The reset countdown is not republished on a timer, so it can be stale while the session is idle.

The bundled pi-fast extension already publishes status key `fast` with `"fast"` while fast mode is on and `undefined` otherwise.

### `/what-consumed-my-session-limit-and-tokens`

`/what-consumed-my-session-limit-and-tokens` takes no flags or subcommands. Run it to generate a local HTML report covering TLH sessions within the current provider session-limit window across all projects under the same session root.

The report is built from sanitized session analysis only. It omits raw transcript text, raw tool arguments, and raw tool-result payloads. It uses the current subscription usage snapshot when available, with a trailing five-hour fallback when TLH cannot resolve an exact provider window.

---

## Model-facing subagent tools

TLH ships the `subagent` tool as first-party runtime functionality. It is a model-facing tool, not a slash command you need to invoke manually. `subagent` supports only direct single or parallel execution (see [subagents.md](subagents.md#dispatch-and-tool-surface) for the async/await mode matrix), plus the closed action set `list`, `get`, `status`, `interrupt`, `resume`, `steer`, and `doctor`. Each child starts a fresh session; caller `context`, agent `defaultContext`, and turn budgets are not supported. TLH-tracked async work uses a detached OS child process managed by TLH, not the removed external pi-intercom detach request/result/control integration. Saved chains and mutating agent-management actions are not in the model-facing TLH contract.

The active TLH primary agent normally handles these tools for you. See [subagents.md](subagents.md) for dispatch fields, fresh-session/user/project-scope isolation, async control and durable resume behavior, native `contact_supervisor`, timeouts, diagnostics, artifacts, migration, and undo steps. Project custom embedded-agent paths and trust rules are in [custom-subagents.md](custom-subagents.md).

## Project custom subagents

Custom subagents are not a slash command. Project-owned agents use the exact direct Git-root path `.tlh/agents/custom/<UPPERCASE-SLUG>.md`; persist trust for the validated Git root, then explicitly request one naturally by slug from an enabled primary agent. Generic profile, package, project `.pi/.agents`, configured-directory, and settings-based custom sources do not authorize targets. See [custom-subagents.md](custom-subagents.md) for strict frontmatter, trust boundaries, persisted-identity reauthorization, resume limits, troubleshooting, and removal.

---

## Packaged first-party extension commands

These commands ship inside the TLH package itself rather than through separately managed default-extension installs.

| Command                  | Extension           | Description                                                                                                                                         |
| ------------------------ | ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/annotate-last-message [N]` | `the-last-harness`  | Open a native annotation window for the latest (or Nth latest) assistant message and send submitted feedback to the agent                           |
| `/annotate-git-diff`     | `annotate-git-diff` | Open a native git-diff review window; clicking Submit sends review feedback to the agent, closing with unsent comments pastes a draft to the editor |
| `/subagents-doctor`      | `subagents`         | Show first-party subagent runtime diagnostics                                                                                                       |

### `/annotate-last-message`

`/annotate-last-message` opens a lightweight native Glimpse annotation window for the latest completed assistant message on the current session branch.

#### Requirements

- Run it from an interactive TLH session with editor access; it will not work in non-interactive/headless command contexts.
- The current branch must already contain a completed assistant message with text. If the latest assistant turn is still running or has no text content, wait for a normal text reply before rerunning the command.
- It needs a desktop session that can open a local native window. Headless shells and SSH-only sessions will not work unless they can display that window locally.
- TLH packages the UI assets locally. `/annotate-last-message` does **not** require CDN access or general internet access just to render the annotation window.
- Like the rest of TLH, it stays inside the isolated TLH profile and does not read or write normal Pi config under `~/.pi/agent`.

#### Behavior

- Finds the latest completed assistant message on the active session branch and shows it with line numbers plus section-level grouping.
- Lets you leave overall, section, and inline comments in one lightweight first-party TLH window.
- When you submit, TLH sends a structured planning-oriented feedback prompt directly to the agent as a follow-up message. Your existing editor text is left untouched. Closing the window discards unsent notes.
- Blank lines cannot be annotated inline; the inline-note button is not shown for empty lines.
- It does not auto-apply code changes or silently mutate prior messages.
- Use `/annotate-last-message` directly when you want to annotate the latest assistant reply, or `/annotate-last-message N` (positive integer, 1 = latest) to annotate an earlier one. N ≥ 2 counts only completed text replies, skipping tool-use and empty turns; the prompt then refers to "your assistant message from N replies ago". Invalid arguments show a usage error; if fewer than N completed replies exist you get an "Only K completed assistant replies" error.
- A section is a run of lines between blank lines. A fenced code block (` ``` ` or `~~~`) stays one section across blank lines, and a block containing only a horizontal rule is not a section.

#### Extension-local notes

See [`extensions/the-last-harness/annotate-last-message/README.md`](../extensions/the-last-harness/annotate-last-message/README.md).

#### Troubleshooting and recovery

- `annotate-last-message requires interactive mode.` → run the command from the TLH TUI rather than a non-interactive command context.
- `No assistant messages found on the current session branch.` → wait until the branch has an assistant reply, then rerun.
- `Only K completed assistant replies found on the current session branch.` → rerun with a smaller `N`.
- `Latest assistant message is incomplete (...)` → wait for the assistant turn to finish, then rerun.
- `Latest assistant message has no text to annotate.` → rerun after a normal text reply; tool-only or empty assistant turns cannot be annotated.
- `A last-message annotation window is already open.` → return to the existing window or close it before opening another.
- `Annotation failed: Glimpse host not found ...` → the local native window runtime is unavailable. Run `tlh update` (or reinstall TLH) to restore the packaged dependency, then rerun from a machine/session that can open native windows.
- There is no separate `tlh defaults` toggle for `/annotate-last-message` because it ships inside TLH itself.

### `/annotate-git-diff`

`/annotate-git-diff` opens a native Glimpse review window for the current git repository.

#### Requirements

- Run it from inside a git repository.
- It needs a desktop session that can open a local native window. Headless shells and SSH-only sessions will not work unless they can display that window locally.
- TLH packages Monaco and Tailwind locally for this UI. Monaco editor, syntax-highlighting tokenizers, and the worker source are all inlined into the review window's HTML at build time, so the window works from any WebView origin (including null-origin WebViews) without runtime file-system fetches. `/annotate-git-diff` does **not** require CDN access or general internet access just to render the review window.
- Like the rest of TLH, it stays inside the isolated TLH profile and does not read or write normal Pi config under `~/.pi/agent`.

#### Behavior

- Review branch diffs, individual commits (including working-tree changes), or the full file snapshot from one window.
- Leave inline, file-level, and overall comments.
- Clicking **Submit** sends a structured review-feedback prompt directly to the agent. If you close the window with comments not yet submitted, TLH pastes the draft prompt into the editor instead — so an accidental window close cannot fire a new agent turn. It does not auto-apply code changes or mutate your normal Pi profile.

#### Attribution

TLH's first-party implementation adapts the MIT-licensed `@ryan_nookpi/pi-extension-diff-review` work and preserves inspiration credit to [`badlogic/pi-diff-review`](https://github.com/badlogic/pi-diff-review). For extension-local notes, see [`extensions/annotate-git-diff/README.md`](../extensions/annotate-git-diff/README.md).

#### Troubleshooting and recovery

- `Review failed: Not inside a git repository.` → change into a git repo and rerun `/annotate-git-diff`.
- `No reviewable files found.` → make or fetch reviewable changes/commits, then rerun `/annotate-git-diff`.
- `Review failed: Glimpse host not found ...` → the local native window runtime is unavailable. Run `tlh update` (or reinstall TLH) to restore the packaged dependency, then rerun from a machine/session that can open native windows.
- If the window says TLH could not load its packaged review assets, the `monaco-editor` package is missing or corrupt in your TLH install (Monaco editor, syntax-highlighting tokenizers, and the worker source are all inlined at build time, not fetched at runtime). Reinstall TLH (or run `tlh update`) to restore the package, then rerun `/annotate-git-diff`. If the problem persists after reinstalling, please file an issue.
- There is no separate `tlh defaults` toggle for `/annotate-git-diff` because it ships inside TLH itself. If you customize TLH packages manually, keep that change inside the isolated TLH profile rather than `~/.pi/agent`.

---

## Packaged prompt templates

These slash commands come from prompt templates bundled inside TLH. They insert canned prompt text into the editor for you to review and send.

| Command                                | Description                                                                      |
| -------------------------------------- | -------------------------------------------------------------------------------- |
| `/analyse-tlh-sessions`                | Analyse the past week of tlh sessions for notable issues without changing files. |
| `/investigate-pr-comments`             | Check PR comments and verify whether each one is valid.                          |
| `/merge-origin-main-into-this-branch`  | Merge `origin/main` into this branch.                                            |
| `/rebase-this-branch-onto-origin-main` | Rebase this branch onto `origin/main`.                                           |

---

## Bundled extension commands

These commands are provided by bundled default extensions and are visible in TLH autocomplete. They are available when the relevant extension is installed and active.

| Command     | Extension              | Description                                                                                 |
| ----------- | ---------------------- | ------------------------------------------------------------------------------------------- |
| `/context`  | `pi-context-inspector` | Open a local HTML breakdown of where this session's context is going                        |
| `/fast`     | `pi-fast`              | Toggle Fast mode for supported direct OpenAI API, OpenAI Codex, and Anthropic Claude models |
| `/mcp`      | `pi-mcp-adapter`       | Show MCP server status                                                                      |
| `/mcp-auth` | `pi-mcp-adapter`       | Authenticate with an MCP server (OAuth)                                                     |

---

## Bundled skill commands

These bundled skills ship with TLH and remain visible in TLH autocomplete.

| Command                | Description                                                                                                            |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `/skill:bb`            | Load the bundled bb skill for inspecting tlh gui threads, projects, and environments through the bb CLI                |
| `/skill:cmux-cli`      | Load the bundled cmux CLI skill for socket, workspace, pane, browser, and automation workflows                         |
| `/skill:ghostty`       | Load the bundled Ghostty skill for driving Ghostty.app on macOS through AppleScript                                    |
| `/skill:herdr-gui-app` | Load the bundled Herdr desktop app skill for the Herdr.app GUI and hc terminals                                        |
| `/skill:herdr-tui`     | Load the bundled Herdr TUI skill for explicitly requested pane, tab, workspace, and agent control                      |
| `/skill:merge-risk`    | Load the bundled merge-risk skill to score a PR on alignment, impact, verification, rollback cost, and error detection |
| `/skill:show-me`       | Load the bundled show-me skill for visual explanations with diagrams, sketches, and focused HTML artifacts             |
| `/skill:tmux`          | Load the bundled tmux skill for session/pane control, output capture, key sending, and prompt monitoring               |

---

## Hidden autocomplete commands

These commands are registered and fully functional, but deliberately excluded from TLH autocomplete suggestions. Type them in full to invoke them.

### Hidden upstream Pi built-ins

| Command          | Description                                                                    |
| ---------------- | ------------------------------------------------------------------------------ |
| `/changelog`     | Show upstream Pi changelog entries; use `/tlh-changelog` for TLH release notes |
| `/import`        | Import and resume a session from a JSONL file                                  |
| `/scoped-models` | Enable or disable models for Ctrl+P cycling                                    |

### Hidden bundled extension commands

| Command        | Extension       | Description                                                                                                  |
| -------------- | --------------- | ------------------------------------------------------------------------------------------------------------ |
| `/quiet-tools` | `pi-quiet-tools` | Show read-only status for the mandatory TLH-managed renderer; this command does not toggle or disable it. |

Scope and Ctrl+O behavior are in [Bundled default extensions](install.md#bundled-default-extensions).

---

## TLH CLI subcommands

These are `tlh` command-line subcommands, distinct from the `/slash commands` used inside a TLH session.

### `tlh sessions`

`tlh sessions` is a read-only session analysis tool. It emits JSON to stdout so you can pipe to `jq`. Run `tlh sessions --mode per-session` for a per-session summary of tool-pair statistics and coverage, `tlh sessions --mode per-tool` for aggregated per-tool statistics across all sessions, or `tlh sessions --mode subagents` for a schema-v1 summary of locally persisted subagent telemetry, including foreground/async runs, usage, runtime, operation coverage, lineage, and synthetic wakeups. Coverage includes bounded correlation-evidence failure counters (`scanCaptureOverflow`, `rescanCaptureOverflow`, `digestMismatch`, and `generationMismatch`); a failed evidence join is omitted rather than trusted. Raw paths, cwd values, project labels, prompts, tasks, outputs, arguments, and raw run identifiers are omitted from the default report; bounded metadata such as roles, models, usage, and costs may still be present. Pass `--include-paths` only when you need local profile and session-directory provenance. The command reads the active isolated profile's session JSONL files, never reads `run-history.jsonl`, does not contact remote telemetry services, and never writes to session or profile files.

### `tlh usage`

`tlh usage` reports the subscription usage stored in the isolated profile (Anthropic Claude and OpenAI Codex/ChatGPT OAuth) without a running session. It is read-only: it reads `<agent-dir>/auth.json` without refreshing or rewriting credentials, makes no model calls, and never prints token material. Run `tlh usage` for a short human summary, `tlh usage --json` for JSON on stdout, or `tlh usage --provider <anthropic|openai-codex>` to report one issuer. The wrapper dispatches it before the MCP adapter startup guard and the runtime, and it exits 2 for argument errors (nothing on stdout) and 1 when the wrapper cannot run the helper (missing or corrupt support files, or no `node`).

```json
{
  "schemaVersion": 1,
  "accounts": [
    {
      "provider": "anthropic",
      "status": "ok",
      "accountKey": "anthropic:account:<uuid>",
      "accountEmail": "<email>",
      "plan": { "id": "pro", "label": "Pro" },
      "windows": [
        { "kind": "five-hour", "label": "5-hour", "usedPercent": 27, "resetsAt": "<iso-timestamp>" }
      ],
      "observedAt": 1760000000000,
      "retryAfterSeconds": null,
      "message": null
    }
  ]
}
```

The authoritative output contract (field meanings, `status` values, window kinds, and which issuers appear) is `UsageReport` in [`scripts/tlh-usage.mts`](../scripts/tlh-usage.mts); hosts should ignore unknown fields and treat `status` values they do not know as unavailable. An unfiltered report omits issuers with no stored OAuth credential, while `--provider` always answers for the requested issuer.

### `tlh version`

`tlh version` reports stable, machine-readable install information for external tools such as tlh-gui. It is read-only, makes no network calls, and dispatches before the MCP adapter startup guard and the runtime. Run `tlh version` for a human summary or `tlh version --json` for pretty-printed JSON on stdout. It exits 0 on success, 2 for argument errors (nothing on stdout), and 1 when the wrapper cannot run the reporter (missing or corrupt support files, or no `node`).

```json
{
  "schemaVersion": 1,
  "tlhVersion": "<tlh-version>",
  "piVersion": "<pi-version>",
  "track": "latest-release",
  "ref": "<release-tag>",
  "repo": "diegopetrucci/the-last-harness",
  "agentDir": "<home>/.the-last-harness/agent",
  "capabilities": ["usage-json"]
}
```

Every field is always present. A missing, invalid, or wrong-typed value is `null` (except `schemaVersion`, `agentDir`, and `capabilities`, which may be `[]`).

| Field           | Source                                                                                                     |
| --------------- | ---------------------------------------------------------------------------------------------------------- |
| `schemaVersion` | Always `1`                                                                                                 |
| `tlhVersion`    | Installed TLH package version; on ref tracks such as `main`, the release version that checkout is based on |
| `piVersion`     | Version of the private Pi runtime package the wrapper execs, read from its `package.json` (no subprocess)  |
| `track`         | Install metadata: `latest-release`, `pinned-tag`, `ref`, or `custom`                                       |
| `ref`           | Installed tag or ref from install metadata: release tag on `latest-release`, tag on `pinned-tag`, ref on `ref`; may be `null` on `custom` or when unknown |
| `repo`          | Install metadata: the source repository                                                                    |
| `agentDir`      | The wrapper's authoritative isolated profile path                                                          |
| `capabilities`  | Capabilities the executing wrapper advertises through the `TLH_WRAPPER_CAPABILITIES` environment variable, filtered to values this reporter knows; `[]` from an older wrapper |

`track` is one of the four values above or `null`; consumers should tolerate new `track` values added in future schema-compatible releases.

`capabilities` is how a host detects that the wrapper it is talking to can dispatch an optional helper; it is sent in the environment rather than as a CLI argument, so an older reporter keeps working from a newer wrapper and reports no `capabilities` at all. Advertised values are `usage-json` today, meaning `tlh usage --json` is available (see [`tlh usage`](#tlh-usage)); the wrapper advertises it only while the installed usage helper passes the same usability guard `tlh usage` uses, so the list never promises a dispatch this install cannot perform. Feature-detect the value rather than comparing versions, and ignore unknown entries, since the list grows in schema-compatible releases.

Known limitation: installs from a non-local custom package source (for example `github:owner/repo` or an npm source) have no resolvable package root, so `tlh version`, `tlh usage`, `tlh doctor`, and `tlh sessions` exit 1 there; consumers fall back as for older TLH.

Only `latest-release` moves to newer releases via `tlh update`. `pinned-tag` reinstalls its tag, `ref` follows that ref, and `custom` requires a manual installer rerun.

Compatibility: fields may be added, but existing fields are never renamed, removed, or retyped without bumping `schemaVersion`. `tlh --version` is unchanged and still reports the Pi runtime version.

Consumers should always pass `--json`. Older TLH wrappers reject the unknown `--json` option with a non-zero exit before any model call, whereas plain `tlh version` on an older TLH is treated as a prompt. Treat a non-zero exit or invalid JSON as unsupported.

---

## Managing bundled extensions

Individual bundled extensions can be disabled without affecting the others. Use `tlh defaults` to list and manage opt-outs:

```sh
tlh defaults list        # show installed defaults and opt-out status
tlh defaults disable <id>  # disable a separately managed default extension (e.g. tlh defaults disable context-inspector)
tlh defaults enable <id>   # re-enable a disabled extension
```

Disabling an extension removes it from the installed packages list on the next `tlh update` run. Its slash commands will no longer be available in new sessions after the extension is unloaded. This opt-out flow applies to separately managed non-critical default extensions only (those in `config/default-extensions.json`); the mandatory `quiet-tools` renderer has no supported disable/off path. First-party packaged extensions like `notify`, `/annotate-last-message`, and `/annotate-git-diff` are not managed by this flow.

### Configuring the notify extension

The `notify` extension is first-party and ships bundled with TLH. It cannot be managed with `tlh defaults disable`; instead, disable it by setting `"enabled": false` in its config file.

Config files are merged at runtime — project config overrides global config:

- `~/.the-last-harness/agent/extensions/notify.json` (default path; may differ if you used `--agent-dir` during install)
- `<project>/.pi/notify.json` (only when the project is trusted)

Example to disable notifications entirely:

```json
{
  "enabled": false
}
```

Key config fields (see [`extensions/notify/README.md`](../extensions/notify/README.md) for the full list):

| Field                 | Default             | Description                                                                                                                                                                                                                                                                                            |
| --------------------- | ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `enabled`             | `true`              | Master on/off switch                                                                                                                                                                                                                                                                                   |
| `onlyWhenInteractive` | `true`              | Skip notifications in non-UI (print) mode                                                                                                                                                                                                                                                              |
| `suppressWhileActive` | `true`              | Hold all notification channels while background subagent work is still running; a notification fires only once the session is genuinely waiting on you, not merely between turns. Set to `false` to notify on every turn completion regardless. Has no effect when the TLH activity tracker is absent. |
| `title`               | `"tlh"`             | Notification title                                                                                                                                                                                                                                                                                     |
| `body`                | `"Ready for input"` | Notification body                                                                                                                                                                                                                                                                                      |
