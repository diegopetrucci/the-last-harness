# Changelog

All notable changes to The Last Harness will be documented in this file.

## Unreleased

## [0.55.1] - 2026-12-30

### Changed

- An install or `tlh update` that leaves TLH unable to start because of its MCP adapter settings now ends with an error and a fix instead of saying TLH is ready; scripts that run it may now see a failure ([docs](docs/mcp.md), [#1156](https://github.com/diegopetrucci/the-last-harness/pull/1156)).

### Fixed

- A force-killed update no longer blocks later ones: `tlh update` removes leftover Git lock files, and stops without changing the checkout if it can see Git still working there ([docs](docs/troubleshooting.md), [#1152](https://github.com/diegopetrucci/the-last-harness/pull/1152)).
- `tlh update` gets TLH starting again after an older `settings.json` is restored, or says what to change ([docs](docs/mcp.md), [#1156](https://github.com/diegopetrucci/the-last-harness/pull/1156)).
- The session-limit report opens and counts earlier usage when the provider sends an invalid window length ([#1161](https://github.com/diegopetrucci/the-last-harness/pull/1161)).

### Internal

- Added a Tini-based runner for validation in Linux cloud containers, which first checks that Node reports test results ([#1151](https://github.com/diegopetrucci/the-last-harness/pull/1151)).
- Added `npm run test:focus` and `npm run test:changed` to run chosen test files or the tests for the current diff ([#1158](https://github.com/diegopetrucci/the-last-harness/pull/1158), [#1159](https://github.com/diegopetrucci/the-last-harness/pull/1159)).
- Added `npm run typecheck:watch` and `npm run build:changed`, which builds the affected runtime projects and skips byte-identical writes ([#1157](https://github.com/diegopetrucci/the-last-harness/pull/1157), [#1160](https://github.com/diegopetrucci/the-last-harness/pull/1160)).
- Cut repeated CLI setup in the Herdr and MCP migration tests ([#1162](https://github.com/diegopetrucci/the-last-harness/pull/1162)).

## [0.55.0] - 2026-12-29

### Changed

- Bumped the pinned Pi runtime 1.11.0 → 1.12.0: ships `semver` 7.8.6 ([GHSA-rfgr-cjwv-66j6](https://github.com/advisories/GHSA-rfgr-cjwv-66j6)), corrects `bash` tool timing, and adds Claude Opus 5.6 and Sonnet 5.6 on Bedrock, Cloudflare AI Gateway, GitHub Copilot and Radius. It also removes some models from the Bedrock, OpenRouter, Hugging Face, Vercel and OpenCode catalogs; TLH's defaults are unaffected.
- Raised the Node 24 minimum from 24.22.1 to 24.24.0 in the installer and `engines`; the Node 26 minimum is unchanged.
- Bumped bundled `pi-web-access` 0.29.6 → 0.29.7: fixes request cancellation, title sanitization, continuation hints and extraction limits, and no longer pulls in the vulnerable `domutils` 3.x ([#1056](https://github.com/diegopetrucci/the-last-harness/pull/1056)).
- `tlh update` is faster: it reuses support files, the installed package and its dependencies when they have not changed ([#1067](https://github.com/diegopetrucci/the-last-harness/pull/1067)).
- Install, update and uninstall no longer run over each other on the same profile: a second one is refused, install state is marked ready only after setup succeeds, and pinned installs check the release asset before changing anything ([docs](docs/install.md), [#1088](https://github.com/diegopetrucci/the-last-harness/pull/1088)).
- Compiled extensions are kept in TLH's private Pi runtime, so launches stay fast after the OS clears the temp folder; the first launch after updating is slow once ([#1035](https://github.com/diegopetrucci/the-last-harness/pull/1035)).
- The installer and uninstaller start far fewer processes when checking that they stay out of `~/.pi` ([#1007](https://github.com/diegopetrucci/the-last-harness/pull/1007)).
- Long sessions use less CPU while typing and streaming ([#1010](https://github.com/diegopetrucci/the-last-harness/pull/1010)).
- Long subagent answers no longer freeze the terminal when they are displayed ([#1015](https://github.com/diegopetrucci/the-last-harness/pull/1015)).
- In regular TUI mode, a tall live subagent card no longer wipes the scrollback on every spinner tick ([#1018](https://github.com/diegopetrucci/the-last-harness/pull/1018)).
- Startup, `/new` and `/resume` are faster when many finished subagent runs are on disk ([#1012](https://github.com/diegopetrucci/the-last-harness/pull/1012)).
- Messages appear sooner after Enter on busy or slow machines: TLH no longer re-checks an unchanged `tk` on every prompt ([#1009](https://github.com/diegopetrucci/the-last-harness/pull/1009)).
- `/annotate-git-diff` lists files and uncommitted changes faster in large repositories, without adding objects to `.git` in most cases ([#1013](https://github.com/diegopetrucci/the-last-harness/pull/1013), [#1017](https://github.com/diegopetrucci/the-last-harness/pull/1017)).
- Clicking between files in a long `/annotate-git-diff` sidebar is much faster, and keyboard focus stays on the opened row ([#1011](https://github.com/diegopetrucci/the-last-harness/pull/1011)).
- On Linux, `npm ci` or deleting `node_modules` no longer freezes TLH while a review window is open ([#1014](https://github.com/diegopetrucci/the-last-harness/pull/1014)).
- Subagents with long command previews or large output do less work to read and draw it ([#1036](https://github.com/diegopetrucci/the-last-harness/pull/1036), [#1037](https://github.com/diegopetrucci/the-last-harness/pull/1037), [#1041](https://github.com/diegopetrucci/the-last-harness/pull/1041)).
- Exact model lookup in large catalogs is faster ([#1038](https://github.com/diegopetrucci/the-last-harness/pull/1038)).
- The launch context estimate is faster with hundreds of skills ([#1040](https://github.com/diegopetrucci/the-last-harness/pull/1040)).
- The session-limit report uses much less memory on large transcripts ([#1039](https://github.com/diegopetrucci/the-last-harness/pull/1039)).
- `tlh sessions --mode subagents` does less repeated work on sessions with duplicated telemetry ([#1095](https://github.com/diegopetrucci/the-last-harness/pull/1095)).
- Footer lines wrap on narrow terminals instead of being cut off with `...` ([#1022](https://github.com/diegopetrucci/the-last-harness/pull/1022)).
- A subagent session started with a ticket now resumes only against the same ticket directory; ticketed sessions created by an older release need a fresh dispatch ([docs](docs/subagents.md), [#1082](https://github.com/diegopetrucci/the-last-harness/pull/1082)).

### Fixed

- `tlh update` no longer waits forever when a Git download over HTTP(S) goes silent; thanks to [@Lazarus-coder](https://github.com/Lazarus-coder) ([#1149](https://github.com/diegopetrucci/the-last-harness/pull/1149), [#1057](https://github.com/diegopetrucci/the-last-harness/pull/1057)).
- `--model <model>:<level>` keeps its thinking level at startup ([#1147](https://github.com/diegopetrucci/the-last-harness/pull/1147)).
- Resetting a saved override for an inactive primary in `/reconcile` no longer changes the active model and effort ([#1147](https://github.com/diegopetrucci/the-last-harness/pull/1147)).
- Forking a session no longer doubles its tokens and cost in the session-limit report ([#1147](https://github.com/diegopetrucci/the-last-harness/pull/1147)).
- The session-limit report no longer shows an expired quota snapshot as the current window ([#1147](https://github.com/diegopetrucci/the-last-harness/pull/1147)).
- A "running" receipt copied into a forked session no longer overrides the completion recorded in the original ([#1147](https://github.com/diegopetrucci/the-last-harness/pull/1147)).
- Retrying an install that stopped just before linking the Pi launcher restores the link without npm ([#1147](https://github.com/diegopetrucci/the-last-harness/pull/1147)).
- `tlh doctor` warns about a leftover Git `index.lock` that blocks updates, without deleting it ([#1147](https://github.com/diegopetrucci/the-last-harness/pull/1147)).
- Tracked files that match an ignore rule stay in the `/annotate-git-diff` branch diff after an unrelated rename ([#1147](https://github.com/diegopetrucci/the-last-harness/pull/1147)).
- A plain `tlh tickets enable` keeps a custom `tk` path chosen earlier while it still works ([#1148](https://github.com/diegopetrucci/the-last-harness/pull/1148)).
- An install or update started right after Ctrl+C no longer fails with `ENOTEMPTY` ([#1109](https://github.com/diegopetrucci/the-last-harness/pull/1109)).
- A failed install no longer deletes the previous `bin/pi` launcher during rollback ([#1047](https://github.com/diegopetrucci/the-last-harness/pull/1047)).
- A failed version check no longer deletes or overwrites a `lib` directory that was replaced during the install ([#1126](https://github.com/diegopetrucci/the-last-harness/pull/1126)).
- Install, update and uninstall no longer hang, or act on a swapped file, when a backup source or a Herdr file is a named pipe or other special file ([#1092](https://github.com/diegopetrucci/the-last-harness/pull/1092), [#1093](https://github.com/diegopetrucci/the-last-harness/pull/1093), [#1125](https://github.com/diegopetrucci/the-last-harness/pull/1125), [#1145](https://github.com/diegopetrucci/the-last-harness/pull/1145)).
- An incomplete MCP settings migration rollback is now reported instead of claiming every copy was removed ([#1091](https://github.com/diegopetrucci/the-last-harness/pull/1091)).
- MCP settings with a missing JSONC value are rejected before migration writes anything ([#1094](https://github.com/diegopetrucci/the-last-harness/pull/1094)).
- The Pi agent directory stays protected when it is a symlink pointing outside `~/.pi` ([#1079](https://github.com/diegopetrucci/the-last-harness/pull/1079), [#1100](https://github.com/diegopetrucci/the-last-harness/pull/1100)).
- npm package specs with surrounding spaces no longer slip past the unsafe MCP migration hold ([#1100](https://github.com/diegopetrucci/the-last-harness/pull/1100)).
- Installer previews reject invalid Pi ownership values and show the right path for `--bin-dir /` ([#1129](https://github.com/diegopetrucci/the-last-harness/pull/1129)).
- GitHub package sources written as tree URLs, with trailing slashes, `git://`, mixed-case `.git` or encoded refs keep the selected tag or branch ([#1066](https://github.com/diegopetrucci/the-last-harness/pull/1066), [#1100](https://github.com/diegopetrucci/the-last-harness/pull/1100), [#1138](https://github.com/diegopetrucci/the-last-harness/pull/1138), [#1141](https://github.com/diegopetrucci/the-last-harness/pull/1141)).
- The bundled subagents extension no longer loads alongside an external `pi-subagents` package written in one of those URL forms ([#1144](https://github.com/diegopetrucci/the-last-harness/pull/1144)).
- Settings and install state saved with a UTF-8 BOM are read correctly, including the telemetry preference and the external subagent package check ([#1139](https://github.com/diegopetrucci/the-last-harness/pull/1139), [#1142](https://github.com/diegopetrucci/the-last-harness/pull/1142)).
- Skill discovery no longer fails on a `settings.json` with a UTF-8 BOM ([#1146](https://github.com/diegopetrucci/the-last-harness/pull/1146)).
- Ticket setup no longer overwrites settings edited while it was running ([#1046](https://github.com/diegopetrucci/the-last-harness/pull/1046)).
- `tlh doctor --repair` applies Gnosis and ticket repairs to the selected settings file ([#1046](https://github.com/diegopetrucci/the-last-harness/pull/1046)).
- Edits made while the installer adds default keybindings or subagent settings are no longer overwritten ([#1087](https://github.com/diegopetrucci/the-last-harness/pull/1087)).
- Two sessions starting together no longer overwrite each other's update-check and model notice state ([#1086](https://github.com/diegopetrucci/the-last-harness/pull/1086)).
- Subagents no longer fail when they read several large images or make hundreds of reads ([#1034](https://github.com/diegopetrucci/the-last-harness/pull/1034)).
- Live detail now shows what a subagent's commands printed ([#1089](https://github.com/diegopetrucci/the-last-harness/pull/1089)).
- A subagent whose output log cannot be written is now reported as failed instead of crashing or being reported as successful ([#1058](https://github.com/diegopetrucci/the-last-harness/pull/1058), [#1061](https://github.com/diegopetrucci/the-last-harness/pull/1061), [#1062](https://github.com/diegopetrucci/the-last-harness/pull/1062), [#1063](https://github.com/diegopetrucci/the-last-harness/pull/1063)).
- A role-limited subagent that exits after its deadline, before the timer fires, no longer counts as successful with a reusable session.
- Parallel subagents can no longer overwrite each other's output file: tasks that share an output path are now refused before launch. A file the child changed is no longer replaced by the fallback output.
- Automatic cleanup no longer deletes subagent runs whose status cannot be read or is not recognized.
- An access error at startup can no longer delete an existing subagent run directory ([#1048](https://github.com/diegopetrucci/the-last-harness/pull/1048)).
- A long task for an agent named `task` is no longer mixed up with its system prompt ([#1048](https://github.com/diegopetrucci/the-last-harness/pull/1048)).
- A malformed `noDeveloper` value is rejected instead of passing the host access check ([#1048](https://github.com/diegopetrucci/the-last-harness/pull/1048)).
- A late Glimpse window error no longer goes unhandled after shutdown ([#1048](https://github.com/diegopetrucci/the-last-harness/pull/1048)).
- Project directories whose names start with two dots, such as `..build`, are accepted for subagents ([#1060](https://github.com/diegopetrucci/the-last-harness/pull/1060)).
- A failed subagent launch no longer leaves a temporary config containing task and ticket text ([#1070](https://github.com/diegopetrucci/the-last-harness/pull/1070)).
- Concurrent or interrupted subagent launches and resumes no longer reuse run directories or leave a resume blocked or half-recorded ([#1090](https://github.com/diegopetrucci/the-last-harness/pull/1090)).
- A detached subagent that dies during launch no longer stays listed as running ([#1084](https://github.com/diegopetrucci/the-last-harness/pull/1084)).
- A finished background subagent no longer shows stale running counts and live activity ([#1084](https://github.com/diegopetrucci/the-last-harness/pull/1084)).
- Completed background jobs are no longer shown as active ([#1066](https://github.com/diegopetrucci/the-last-harness/pull/1066)).
- Subagent status, recovery and reports keep `tool_budget_blocked` outcomes and validate run IDs and session evidence consistently ([#1066](https://github.com/diegopetrucci/the-last-harness/pull/1066)).
- A finished subagent no longer also produces a second, failed result, and no completion is announced before its outcome is saved ([#1064](https://github.com/diegopetrucci/the-last-harness/pull/1064)).
- A second interrupt cancels a soft-paused subagent ([#1069](https://github.com/diegopetrucci/the-last-harness/pull/1069)).
- Parallel subagents that pause keep their results and pause notices consistent, including while a resume is pending ([#1069](https://github.com/diegopetrucci/the-last-harness/pull/1069), [#1080](https://github.com/diegopetrucci/the-last-harness/pull/1080)).
- A parent abort takes priority over a soft interrupt ([#1069](https://github.com/diegopetrucci/the-last-harness/pull/1069)).
- A live resume that gets no acknowledgement reports an unknown outcome instead of waiting indefinitely; check the child session before retrying ([#1069](https://github.com/diegopetrucci/the-last-harness/pull/1069), [#1080](https://github.com/diegopetrucci/the-last-harness/pull/1080)).
- One failing control request no longer discards the other queued ones ([#1080](https://github.com/diegopetrucci/the-last-harness/pull/1080)).
- Subagents stopped by stale-run recovery no longer show live tools or attention warnings ([#1083](https://github.com/diegopetrucci/the-last-harness/pull/1083)).
- Stale-run recovery restores a child's missing result when the saved evidence is unambiguous ([#1083](https://github.com/diegopetrucci/the-last-harness/pull/1083)).
- Inconsistent saved times or a clock moving backwards no longer produce wrong subagent status or elapsed time ([#1083](https://github.com/diegopetrucci/the-last-harness/pull/1083)).
- A late runner can no longer recreate a result that was already consumed ([#1083](https://github.com/diegopetrucci/the-last-harness/pull/1083)).
- Overlapping background cleanup sweeps no longer run at once ([#1085](https://github.com/diegopetrucci/the-last-harness/pull/1085)).
- Subagent elapsed times keep explicit durations, including zero ([#1142](https://github.com/diegopetrucci/the-last-harness/pull/1142)).
- Cancelled and still-running subagents are no longer offered for revival ([#1142](https://github.com/diegopetrucci/the-last-harness/pull/1142)).
- Suggested Revive commands only use run IDs that resume accepts ([#1142](https://github.com/diegopetrucci/the-last-harness/pull/1142)).
- Revive picks a failed child first, then paused, then completed, and favors the child waiting on a supervisor ([#1142](https://github.com/diegopetrucci/the-last-harness/pull/1142)).
- Restored background jobs no longer mix agent names and status from different updates ([#1142](https://github.com/diegopetrucci/the-last-harness/pull/1142)).
- A newer `run-history.jsonl` no longer makes a subagent report zero tokens or count history as a session ([#1143](https://github.com/diegopetrucci/the-last-harness/pull/1143)).
- `tlh sessions` and the session-limit report no longer count run history or subagent debug artifacts ([#1140](https://github.com/diegopetrucci/the-last-harness/pull/1140)).
- `tlh sessions` reports sessions that become unreadable during a rescan and no longer opens unbounded files at once ([#1071](https://github.com/diegopetrucci/the-last-harness/pull/1071), [#1072](https://github.com/diegopetrucci/the-last-harness/pull/1072)).
- Token and cost totals in usage reports and the footer are more consistent ([#1066](https://github.com/diegopetrucci/the-last-harness/pull/1066)).
- Subscription usage returns after switching back to the stored credential ([#1081](https://github.com/diegopetrucci/the-last-harness/pull/1081)).
- A late usage response for a previous credential no longer replaces the current one ([#1081](https://github.com/diegopetrucci/the-last-harness/pull/1081)).
- The footer no longer shows Git or pull request details from a previous directory ([#1082](https://github.com/diegopetrucci/the-last-harness/pull/1082)).
- Review feedback and startup tasks that finish late no longer act on a closed or newer session ([#1082](https://github.com/diegopetrucci/the-last-harness/pull/1082)).
- TLH picks the right ticket directory after a repository is initialized or removed, and keeps it while Git is unavailable ([#1082](https://github.com/diegopetrucci/the-last-harness/pull/1082)).
- One unreadable file or unborn nested repository no longer empties the uncommitted changes list outside repositories with submodules, and unreadable files say so instead of showing as deleted ([#1013](https://github.com/diegopetrucci/the-last-harness/pull/1013)).
- Annotation windows no longer break on messages or paths containing template markers such as `__INLINE_JS__` ([#1059](https://github.com/diegopetrucci/the-last-harness/pull/1059)).
- `/annotate-last-message` resets the Escape discard warning when you edit feedback ([#1133](https://github.com/diegopetrucci/the-last-harness/pull/1133)).
- Closing a review window keeps open file and overall notes, and Submit in `/annotate-git-diff` asks before sending an unsaved note ([#1133](https://github.com/diegopetrucci/the-last-harness/pull/1133)).
- Switching files quickly no longer exposes the wrong review editor ([#1133](https://github.com/diegopetrucci/the-last-harness/pull/1133)).
- Added text files keep their scroll position in `/annotate-git-diff` ([#1133](https://github.com/diegopetrucci/the-last-harness/pull/1133)).
- Cutting text in `/annotate-git-diff` deletes it only after the clipboard write succeeds ([#1137](https://github.com/diegopetrucci/the-last-harness/pull/1137)).
- Comments on files removed during a refresh keep their path and are marked `[no longer in review]` ([#1137](https://github.com/diegopetrucci/the-last-harness/pull/1137)).
- A file that replaces a directory, or the reverse, no longer hides one of them in the sidebar ([#1137](https://github.com/diegopetrucci/the-last-harness/pull/1137)).

### Internal

- Added `npm run validate:changed` for docs-only and test-only diffs, dropped the duplicate type check from `check:runtime`, and made CI faster: macOS jobs run only on pull requests, installer smoke runs in parallel groups and installer tests stay offline ([#1008](https://github.com/diegopetrucci/the-last-harness/pull/1008), [#1024](https://github.com/diegopetrucci/the-last-harness/pull/1024), [#1028](https://github.com/diegopetrucci/the-last-harness/pull/1028), [#1101](https://github.com/diegopetrucci/the-last-harness/pull/1101), [#1103](https://github.com/diegopetrucci/the-last-harness/pull/1103)).
- Tests now use isolated profiles, processes and fixtures, stop what they start, and fail on writes to the decoy Pi profile; subagent test files run directly no longer inherit `PI_SUBAGENT_*` ([#1050](https://github.com/diegopetrucci/the-last-harness/pull/1050), [#1096](https://github.com/diegopetrucci/the-last-harness/pull/1096), [#1108](https://github.com/diegopetrucci/the-last-harness/pull/1108), [#1127](https://github.com/diegopetrucci/the-last-harness/pull/1127), [#1131](https://github.com/diegopetrucci/the-last-harness/pull/1131), [#1147](https://github.com/diegopetrucci/the-last-harness/pull/1147)).
- Made flaky tests deterministic ([#1053](https://github.com/diegopetrucci/the-last-harness/pull/1053), [#1055](https://github.com/diegopetrucci/the-last-harness/pull/1055), [#1068](https://github.com/diegopetrucci/the-last-harness/pull/1068)).
- Shared test fixtures, pruned retired cases and tightened assertions ([#1051](https://github.com/diegopetrucci/the-last-harness/pull/1051), [#1052](https://github.com/diegopetrucci/the-last-harness/pull/1052), [#1054](https://github.com/diegopetrucci/the-last-harness/pull/1054), [#1104](https://github.com/diegopetrucci/the-last-harness/pull/1104), [#1123](https://github.com/diegopetrucci/the-last-harness/pull/1123)).
- Fixed the startup performance check escalating to SIGKILL on macOS ([#1147](https://github.com/diegopetrucci/the-last-harness/pull/1147)).
- Source-of-truth checks now cover root and nested `.mjs` files, event names, the primary-agent roster and the context cap ([#1006](https://github.com/diegopetrucci/the-last-harness/pull/1006), [#1042](https://github.com/diegopetrucci/the-last-harness/pull/1042), [#1043](https://github.com/diegopetrucci/the-last-harness/pull/1043), [#1044](https://github.com/diegopetrucci/the-last-harness/pull/1044)).
- Shared installer, updater, annotation, telemetry and subagent rules that had been copied between modules, and aligned launch telemetry with subagent override selection ([#1065](https://github.com/diegopetrucci/the-last-harness/pull/1065), [#1074](https://github.com/diegopetrucci/the-last-harness/pull/1074), [#1075](https://github.com/diegopetrucci/the-last-harness/pull/1075), [#1076](https://github.com/diegopetrucci/the-last-harness/pull/1076), [#1077](https://github.com/diegopetrucci/the-last-harness/pull/1077), [#1078](https://github.com/diegopetrucci/the-last-harness/pull/1078), [#1128](https://github.com/diegopetrucci/the-last-harness/pull/1128), [#1130](https://github.com/diegopetrucci/the-last-harness/pull/1130), [#1132](https://github.com/diegopetrucci/the-last-harness/pull/1132), [#1136](https://github.com/diegopetrucci/the-last-harness/pull/1136)).
- Derived and shared types across subagents, extensions, installer and tooling ([#1111](https://github.com/diegopetrucci/the-last-harness/pull/1111), [#1112](https://github.com/diegopetrucci/the-last-harness/pull/1112), [#1113](https://github.com/diegopetrucci/the-last-harness/pull/1113), [#1114](https://github.com/diegopetrucci/the-last-harness/pull/1114), [#1115](https://github.com/diegopetrucci/the-last-harness/pull/1115), [#1116](https://github.com/diegopetrucci/the-last-harness/pull/1116), [#1117](https://github.com/diegopetrucci/the-last-harness/pull/1117), [#1118](https://github.com/diegopetrucci/the-last-harness/pull/1118), [#1119](https://github.com/diegopetrucci/the-last-harness/pull/1119), [#1120](https://github.com/diegopetrucci/the-last-harness/pull/1120), [#1121](https://github.com/diegopetrucci/the-last-harness/pull/1121), [#1122](https://github.com/diegopetrucci/the-last-harness/pull/1122), [#1124](https://github.com/diegopetrucci/the-last-harness/pull/1124)).
- Added compile-time checks for project-agent trust and persisted terminal results ([#1134](https://github.com/diegopetrucci/the-last-harness/pull/1134), [#1135](https://github.com/diegopetrucci/the-last-harness/pull/1135)).
- Subagent failures use Pi's native tool result ([#1049](https://github.com/diegopetrucci/the-last-harness/pull/1049)).
- Noted that the TLH GUI no longer grows the extension cache ([#1045](https://github.com/diegopetrucci/the-last-harness/pull/1045)).

## [0.54.0] - 2026-12-24

### Removed

- Removed the experimental `session-mirror-observer` iPhone companion mirroring and its `/session-mirror-observer` command; it was off by default ([#999](https://github.com/diegopetrucci/the-last-harness/pull/999)).

### Changed

- The [Rex setup guide](docs/integrations.md#restored-pane-is-blank) now explains when to remove the Powerlevel10k workaround. Rex Server 1.0.1 restored TLH sessions on macOS with the theme enabled ([#987](https://github.com/diegopetrucci/the-last-harness/pull/987), [#967](https://github.com/diegopetrucci/the-last-harness/issues/967)).
- Bumped bundled `pi-mcp-adapter` 5.5.0 → 5.6.2: servers can only open `http`/`https` links, one-shot runs no longer hang with kept-alive bearer-command servers, config values accept `${VAR:-default}`, tool names over the provider limit are shortened to 64 characters (update settings that use the full name), unknown `mcp` actions return an error, and Node 26 before 26.15.1 cannot reach HTTP MCP servers.
- Bumped bundled `pi-web-access` 0.29.5 → 0.29.6: short rate limits are retried, complete short static pages are accepted, single-query `get_search_content` needs no selector, and `fetchContent.preferMarkdown` and `fetchContent.userAgent` are available (both off by default).
- The architect and developer prompts now cover in-progress reverts and `git am`, and the architect prompt no longer tells developers not to run `--continue` ([#988](https://github.com/diegopetrucci/the-last-harness/pull/988)).
- TLH starts a little faster than 0.53.1.

### Fixed

- The annotate view renders tab-indented lines literally instead of as headings, quotes or rules ([#998](https://github.com/diegopetrucci/the-last-harness/pull/998)).

### Internal

- Derived tests from canonical sources instead of hardcoded copies: Pi and MCP pins, packaged model defaults, installer Node minimums, and primary subagent event names ([#989](https://github.com/diegopetrucci/the-last-harness/pull/989), [#990](https://github.com/diegopetrucci/the-last-harness/pull/990), [#991](https://github.com/diegopetrucci/the-last-harness/pull/991), [#992](https://github.com/diegopetrucci/the-last-harness/pull/992), [#995](https://github.com/diegopetrucci/the-last-harness/pull/995)).
- Added checks that discover new consumers of packaged model defaults and subagent events, scan tests for hardcoded default-extension pins, and enforce the installer Node minimum in workflow cache keys ([#994](https://github.com/diegopetrucci/the-last-harness/pull/994), [#996](https://github.com/diegopetrucci/the-last-harness/pull/996), [#997](https://github.com/diegopetrucci/the-last-harness/pull/997)).
- Replaced contributor prose with checks and pruned unused agent text ([#993](https://github.com/diegopetrucci/the-last-harness/pull/993)).
- Context-window policy key names, thinking levels and child-session environment names now each come from one shared module ([#1002](https://github.com/diegopetrucci/the-last-harness/pull/1002), [#1003](https://github.com/diegopetrucci/the-last-harness/pull/1003), [#1004](https://github.com/diegopetrucci/the-last-harness/pull/1004)).

## [0.53.1] - 2026-12-22

### Changed

- The Anthropic default models move from Claude Opus 5.5 to Opus 5.6 (architect, product, rush, bug-hunter, oracle, code-reviewer, contrarian) and from Sonnet 5.5 to Sonnet 5.6 (developer); effort levels are unchanged.
- `/fast` does not cover Opus 5.6 yet; Opus 5.5 remains selectable for fast mode ([#986](https://github.com/diegopetrucci/the-last-harness/issues/986)).

## [0.53.0] - 2026-12-22

### Changed

- Bumped the pinned Pi runtime 1.10.0 → 1.11.0: Claude Opus 5.6 and Sonnet 5.6 are selectable (TLH defaults unchanged), `@` file completion inserts plain paths, long transcripts stream with less CPU and long prompts edit faster, Markdown file links are clickable, and `gpt-5`, `gpt-5-mini`, `gpt-5-nano`, `gpt-5-pro`, `o3` and `o3-pro` leave the direct `openai` provider catalog ([#984](https://github.com/diegopetrucci/the-last-harness/pull/984)).
- Bumped bundled `pi-dirty-repo-guard` 0.1.13 → 0.1.15 and `pi-inline-bash` 0.1.14 → 0.1.17.
- Refreshed the bundled `tmux` skill: `find-sessions.sh` matches session names literally, also finds sockets whose names start with a dot, and reports sessions with several clients as attached, and `wait-for-text.sh` exits on an invalid pattern instead of polling.

### Internal

- Refreshed direct dependencies and tooling (`@tailwindcss/browser`, `monaco-editor`, `oxlint`, `oxfmt`, `@types/node`), excluded the frozen `session-mirror/v1` files from oxfmt, and fixed new oxlint findings in tests.

## [0.52.1] - 2026-12-18

### Changed

- The `oracle` and `contrarian` subagents' `openai-codex` default moves from GPT-6.2 Astra to GPT-6.3 Astra; GPT-6.2 Astra remains selectable ([#978](https://github.com/diegopetrucci/the-last-harness/pull/978)).
- Raised the Node 26 minimum to 26.15.1 in the installer and `engines`, rejecting 26.12.1–26.15.0 (affected by CVE-2026-143945); the Node 24 minimum is unchanged ([#979](https://github.com/diegopetrucci/the-last-harness/pull/979)).
- Bumped bundled `pi-fast` 0.1.14 → 0.1.15 so `/fast` supports GPT-6.3 Astra; Ultrafast still refuses it ([#981](https://github.com/diegopetrucci/the-last-harness/pull/981)).
- Bumped bundled `pi-context-inspector` 0.1.17 → 0.1.21 ([#981](https://github.com/diegopetrucci/the-last-harness/pull/981)).
- Bumped bundled `pi-web-access` 0.29.4 → 0.29.5: it requires Node 26.15.1 on Node 26, and HTML extraction uses the patched `css-what` ([#982](https://github.com/diegopetrucci/the-last-harness/pull/982)).

### Fixed

- Project MCP servers no longer prompt for per-server approval; project trust is the only gate, which fixes `tlh gui` "Could not load models for TLH" in projects with an unapproved `.mcp.json` server (bundled `pi-mcp-adapter` 5.4.0 → 5.5.0) ([#980](https://github.com/diegopetrucci/the-last-harness/pull/980)).
- The `developer` subagent no longer stashes, resets, restores, cleans, or aborts any git state (including its own work and an in-progress merge or rebase) without user authorization ([#883](https://github.com/diegopetrucci/the-last-harness/pull/883)).

## [0.52.0] - 2026-12-15

### Added

- `tlh usage [--json] [--provider <anthropic|openai-codex>]` reports read-only subscription usage through the managed wrapper, and `tlh version --json` now lists the wrapper's `capabilities` (`usage-json`) so hosts such as tlh-gui can feature-detect support ([#968](https://github.com/diegopetrucci/the-last-harness/pull/968), [docs](docs/commands.md#tlh-usage)).

### Changed

- Bumped the pinned Pi runtime 1.7.0 → 1.10.0 and the bundled `pi-anthropic-auth` extension 3.6.0 → 3.9.0 ([#964](https://github.com/diegopetrucci/the-last-harness/pull/964), [#976](https://github.com/diegopetrucci/the-last-harness/pull/976)).
- Herdr.app terminals now resume a kept `tlh` session by default: the resume bridge is on when `TLH_PROGRAM_RESUME` is unset inside a herdr-core terminal, Rex and other terminals stay opt-in, and `TLH_PROGRAM_RESUME=0` turns it off ([docs](docs/integrations.md#program-resume-osc-7577), [#958](https://github.com/diegopetrucci/the-last-harness/issues/958), [#974](https://github.com/diegopetrucci/the-last-harness/pull/974)).

### Fixed

- Background subagents that run several tools at once are no longer reported as needing attention while a slower tool is still running, and progress keeps showing the tool that is still running ([#952](https://github.com/diegopetrucci/the-last-harness/pull/952)).
- Background subagents that are streaming output are no longer flagged as needing attention while the output is flowing ([#952](https://github.com/diegopetrucci/the-last-harness/pull/952)).
- The session-limit report now includes the current session when it was opened from a file outside the default session directory (`tlh --session <path>`), and no longer fails when the default sessions root is missing ([#964](https://github.com/diegopetrucci/the-last-harness/pull/964)).
- `/tokens` now reports nested model usage that Pi records from extensions and from tool results, and that it previously omitted, in its own section ([#966](https://github.com/diegopetrucci/the-last-harness/pull/966)).
- Pressing Escape to stop a run no longer sends a "Ready for input" notification (terminal, desktop, bell, or sound) once the run settles ([#973](https://github.com/diegopetrucci/the-last-harness/pull/973)).
- The system prompt no longer names the previous model after a model switch at session start ([#976](https://github.com/diegopetrucci/the-last-harness/pull/976)).
- Bumped bundled `pi-mcp-adapter` 5.3.0 → 5.4.0: MCP servers that share a name but resolve to different URLs no longer overwrite each other's OAuth sign-in; existing OAuth sign-ins are not reused, so each OAuth-signed-in server needs one fresh `/mcp-auth <server>` after the update, while a saved plaintext token file for the same server URL is still imported and stored bearer tokens are unaffected.

### Internal

- Fixed the flaky `pi-subagent-test-*` temp-dir leak: leak reports now name the real test file and list leaked contents, and async integration tests reap detached runners and mock-Pi children before removing their temp dirs ([#969](https://github.com/diegopetrucci/the-last-harness/pull/969)).
- `CHANGELOG.md` entries are now written at release time instead of per PR, so contributors no longer come back to add a PR link after opening one ([docs](docs/releasing.md#changelog-entry-rules), [#970](https://github.com/diegopetrucci/the-last-harness/pull/970)).
- `npm run check:runtime` now fails when the Oxfmt or Oxlint generated-output lists drift from `.gitattributes`, so generated files keep the complexity exemptions their sources have ([#971](https://github.com/diegopetrucci/the-last-harness/pull/971)).
- `npm run lint` now fails on unused `eslint-disable`/`oxlint-disable` directives, and the two dead directives are removed ([#972](https://github.com/diegopetrucci/the-last-harness/pull/972)).

## [0.51.2] - 2026-12-03

### Changed

- The primary/non-child context cap is raised from 350k to 400k, so auto-compaction triggers at about 384k under Pi's default `compaction.reserveTokens`; the developer child ceiling is unchanged ([#957](https://github.com/diegopetrucci/the-last-harness/pull/957)).

### Internal

- Moved the brand marks from `docs/brand/` to `assets/brand/` and added a single-colour tlh glyph for tinted icon catalogs ([#959](https://github.com/diegopetrucci/the-last-harness/pull/959)).

## [0.51.1] - 2026-12-01

### Fixed

- Bumped bundled `pi-mcp-adapter` 5.2.0 → 5.3.0: macOS Keychain prompts no longer freeze the session, and lazy servers with saved OAuth or bearer credentials connect on first use ([#955](https://github.com/diegopetrucci/the-last-harness/pull/955)).

## [0.51.0] - 2026-11-30

### Changed

- The installer and full `tlh update` now move eligible held TLH-managed MCP adapter profiles (single exact pin below 3.0.0, no global `mcp.json`/`mcp-adapter.json`) to the native v5 adapter; set `tlh.mcpAdapter.stayOnLegacy: true` to opt out, and rename project `.pi/mcp.json` files that hold adapter-only fields to `.pi/mcp-adapter.json` ([docs](docs/mcp.md#automatic-installer-cutover), [#948](https://github.com/diegopetrucci/the-last-harness/pull/948)).

### Fixed

- Installer, `tlh update`, `tlh doctor --repair` and `tlh defaults` no longer overwrite `settings.json` changes made by a running tlh session; they now cooperate with Pi's settings lock and fail or retry without writing ([docs](docs/install.md#concurrent-settings-writes), [#949](https://github.com/diegopetrucci/the-last-harness/pull/949)).
- `tlh defaults migrate-mcp` now moves an eligible profile's adapter pin when there are no config files to copy, `tlh update` also repairs a stale pre-v5 adapter cache under a managed exact native pin, and `tlh doctor` warns about legacy-format project `.pi/mcp.json` files on v5 ([docs](docs/mcp.md#doctor-coverage), [#948](https://github.com/diegopetrucci/the-last-harness/pull/948)).
- On systems whose `tr` is uutils (e.g. Ubuntu 26.04), uninstall could misread install-state and omit the `--force-include-pi` hint for a legacy `~/.local/bin/pi` ([#947](https://github.com/diegopetrucci/the-last-harness/pull/947)).

### Internal

- Corrected the manual settings-lock recovery step to stop Pi processes as well as tlh sessions ([docs](docs/install.md#concurrent-settings-writes), [#951](https://github.com/diegopetrucci/the-last-harness/pull/951)).
- Documented running the release startup-performance check from an empty temporary directory in the primary session ([docs](docs/releasing.md#prepare-a-release), [#946](https://github.com/diegopetrucci/the-last-harness/pull/946)).

## [0.50.1] - 2026-11-29

### Changed

- Documented Rex program-resume setup and the blank restored pane workaround for prompt frameworks such as Powerlevel10k ([docs](docs/integrations.md#set-up-resume-in-rex), [#934](https://github.com/diegopetrucci/the-last-harness/issues/934), [#942](https://github.com/diegopetrucci/the-last-harness/pull/942)).

### Fixed

- `tlh update` now repairs a stale TLH-managed native MCP adapter install whose exact pin advanced (for example 5.0.2 → 5.2.0) by running an isolated `pi install` of the pinned source, so the startup guard no longer refuses launch ([#943](https://github.com/diegopetrucci/the-last-harness/issues/943), [#944](https://github.com/diegopetrucci/the-last-harness/pull/944)).

## [0.50.0] - 2026-11-28

### Added

- Added `/skill:bb`, a first-party skill for inspecting bb (tlh gui) threads, projects, and environments through the installed bb CLI ([#939](https://github.com/diegopetrucci/the-last-harness/pull/939)).
- Opt-in `TLH_PROGRAM_RESUME=1` lets OSC 7577 terminals such as Rex and Herdr.app resume plain interactive `tlh` sessions as `tlh --session <uuid>`; off by default ([docs](docs/integrations.md#program-resume-osc-7577), [#934](https://github.com/diegopetrucci/the-last-harness/issues/934), [#938](https://github.com/diegopetrucci/the-last-harness/pull/938)).

### Fixed

- The `tlh` wrapper now refuses Pi's `--agent-dir` flag so Pi 1.7.0 cannot be pointed away from the isolated TLH profile ([docs](docs/install.md#installer-options), [#932](https://github.com/diegopetrucci/the-last-harness/issues/932), [#937](https://github.com/diegopetrucci/the-last-harness/pull/937)).
- The `tlh` wrapper now removes `OSC7577_TOKEN` before launching anything, so terminal program-resume cannot restore a TLH pane through a bare `pi` that bypasses the wrapper ([docs](docs/integrations.md#program-resume-osc-7577), [#931](https://github.com/diegopetrucci/the-last-harness/issues/931), [#933](https://github.com/diegopetrucci/the-last-harness/pull/933)).
- Rex session-start context is now gated on `REX_BLOCK`, which Rex sets in panes, instead of `REX_SESSION`, which it never sets, so the context is actually injected ([docs](docs/integrations.md#rex-integration), [#935](https://github.com/diegopetrucci/the-last-harness/issues/935), [#936](https://github.com/diegopetrucci/the-last-harness/pull/936)).

### Changed

- Bumped the bundled Pi runtime from `1.6.0` to `1.7.0` ([#932](https://github.com/diegopetrucci/the-last-harness/issues/932), [#937](https://github.com/diegopetrucci/the-last-harness/pull/937), [Pi v1.7.0](https://github.com/earendil-works/pi/releases/tag/v1.7.0)). Pi removed its own telemetry and `PI_TELEMETRY` (TLH still honours `PI_TELEMETRY=0` for its launch telemetry); Pi split `showCacheMissNotices` into `notices.*` settings with unchanged behaviour; and Pi's exit hint now prints `pi --agent-dir ...`, so resume with `tlh --session <id>` instead.

## [0.49.0] - 2026-11-24

### Added

- The architect now names an unnamed session with a short label after creating tickets, via an architect-only `name_session` tool that never overwrites an existing name ([#917](https://github.com/diegopetrucci/the-last-harness/pull/917)).
- Added `/skill:ghostty`, a first-party macOS skill that drives Ghostty.app through its AppleScript dictionary ([#928](https://github.com/diegopetrucci/the-last-harness/pull/928)).

### Changed

- Bumped bundled `pi-mcp-adapter` 5.0.2 → 5.2.0: MCP Apps UI is now off by default (set `MCP_UI_VIEWER=auto` to restore it), and Xcode `mcpbridge` connects lazily on first use ([#929](https://github.com/diegopetrucci/the-last-harness/pull/929)).
- Retired the packaged `compaction.reserveTokens` default (`49152`); Pi's default reserve now applies, and a one-time cleanup removes the old TLH-written value only from profiles carrying the TLH marker. Set `compaction.reserveTokens` yourself if you want a custom value ([docs](docs/install.md#compaction-reserve-default), [#785](https://github.com/diegopetrucci/the-last-harness/issues/785), [#927](https://github.com/diegopetrucci/the-last-harness/pull/927)).
- Bumped bundled `pi-anthropic-auth` 3.5.0 → 3.6.0: Claude Pro/Max OAuth requests now use Pi message threads, with the billing header on every continuation ([#891](https://github.com/diegopetrucci/the-last-harness/issues/891), [#924](https://github.com/diegopetrucci/the-last-harness/pull/924)).
- Bumped the bundled Pi runtime from `1.5.2` to `1.6.0`. Extension `render()` now returns `readonly string[]`, so extensions that mutate render output must copy it; `find` path patterns are now relative to the search directory; Anthropic message threads now apply to any provider with an `api.anthropic.com` base URL ([review evidence](https://github.com/diegopetrucci/the-last-harness/blob/c3d2da9a/docs/upstream-sync-inventory.md#historical-pi-160-review-evidence), [#921](https://github.com/diegopetrucci/the-last-harness/pull/921)).
- Bundled OpenAI Codex defaults moved from `gpt-6.1-sol` to `gpt-6.2-sol` and from `gpt-6-astra` to `gpt-6.2-astra` ([#921](https://github.com/diegopetrucci/the-last-harness/pull/921)).
- Bumped bundled `pi-fast` 0.1.11 → 0.1.14 and `pi-quiet-tools` 0.1.15 → 0.1.18. `pi-fast` adds Fast mode for GPT-6.2 Sol/Astra (Codex priority and direct OpenAI API), extends `/ultrafast` to GPT-6.2 Astra/Sol and GPT-6.1 Sol on direct OpenAI API keys, adds `gpt-6.1-terra` (and `gpt-5.6-sol` on direct API) and Claude Fable 5.2 and Mythos 5.2, and drops Claude Opus 4.8 from Anthropic Fast mode. `pi-quiet-tools` adds Pi 1.6.0 readonly `render()` compatibility and uses Pi's context `keyHint` for the expand hint.
- Bumped the bundled managed `pi-web-access` default extension pin from `npm:@diegopetrucci/pi-web-access@0.29.3` to `npm:@diegopetrucci/pi-web-access@0.29.4`: `get_search_content` now clamps limits above `maxInlineContentChars` (default 12000) instead of failing, and remaining invalid-limit errors state the allowed range ([#915](https://github.com/diegopetrucci/the-last-harness/pull/915)).
- Inside tmux, OSC 7501 Program Status and notify OSC 777/99 writes are now wrapped in tmux passthrough; requires `set -g allow-passthrough all` ([docs](docs/integrations.md#tmux-passthrough), [#916](https://github.com/diegopetrucci/the-last-harness/pull/916)).

### Fixed

- Auto-scoped `TICKETS_DIR` values inherited from another session are now re-scoped via a `TLH_TICKETS_DIR_AUTO` marker; explicit unmarked values are still preserved ([docs](docs/integrations.md), [#923](https://github.com/diegopetrucci/the-last-harness/pull/923)).
- A model chosen with Ctrl+P cycling now stays active across later prompts instead of being reset to the primary's model ([#920](https://github.com/diegopetrucci/the-last-harness/pull/920), [#873](https://github.com/diegopetrucci/the-last-harness/issues/873)).

### Internal

- Adjusted three subagents test helpers for Pi 1.6.0's readonly `render()` output.
- AGENTS.md now tells agents to fetch and rebase onto `origin/main` before opening a PR ([#918](https://github.com/diegopetrucci/the-last-harness/pull/918)).
- Isolate `HOME`, `USERPROFILE`, and `PI_CODING_AGENT_DIR` in the subagents skills-fallback tests so user skills no longer leak into discovery ([#919](https://github.com/diegopetrucci/the-last-harness/pull/919)).
- Widened or decoupled load-sensitive test deadlines (startup-perf SIGINT cleanup, usage-refresh, three subagent deadline tests), made leak guards name the test that created a leaked temp dir, and made close-grace-timer reap its leaked `sleep` ([#884](https://github.com/diegopetrucci/the-last-harness/issues/884), [#925](https://github.com/diegopetrucci/the-last-harness/pull/925)).

## [0.48.0] - 2026-11-13

### Added

- Added `/skill:herdr-gui-app`, a first-party skill for the Herdr desktop app and its `hc` terminals ([#913](https://github.com/diegopetrucci/the-last-harness/pull/913)).

### Changed

- Removed the update-check opt-outs `tlh.updateCheck.enabled`, `TLH_SKIP_UPDATE_CHECK`, and `PI_SKIP_VERSION_CHECK`; `PI_OFFLINE=1` is now the only way to skip the launch update check ([#910](https://github.com/diegopetrucci/the-last-harness/pull/910)).
- Removed the `tlh.claudeSkills.disabled` opt-out; `.claude/skills` discovery is always on and existing settings are ignored ([#910](https://github.com/diegopetrucci/the-last-harness/pull/910)).
- Install, update, and `tlh doctor --repair` now always enforce the packaged `compaction.reserveTokens`, overwriting existing values; use `compaction.modelOverrides` for per-model reserves ([#910](https://github.com/diegopetrucci/the-last-harness/pull/910)).
- The bundled Herdr skill is now `/skill:herdr-tui` instead of `/skill:herdr` ([#913](https://github.com/diegopetrucci/the-last-harness/pull/913)).
- Bumped the bundled Pi runtime from `1.5.0` to `1.5.2`. Anthropic message threads are now on by default upstream, so live Claude Pro/Max OAuth behavior is a release gate ([#892](https://github.com/diegopetrucci/the-last-harness/pull/892), [#891](https://github.com/diegopetrucci/the-last-harness/issues/891)).

### Fixed

- Bumped bundled `pi-anthropic-auth` from 3.4.3 to 3.5.0 so Claude Pro/Max OAuth requests always carry the billing header under Pi 1.5 message threads and Pi 1.5's reworded prompt is shaped again ([#891](https://github.com/diegopetrucci/the-last-harness/issues/891), [#912](https://github.com/diegopetrucci/the-last-harness/pull/912)).
- Documented that Herdr.app v0.1.15+ ships a built-in TLH entry that the installer's `programs.tlh` entry is layered over ([#909](https://github.com/diegopetrucci/the-last-harness/pull/909)).
- Removed the startup tip for the retired disabled mode ([#895](https://github.com/diegopetrucci/the-last-harness/pull/895)).
- Removed outdated install-docs guidance that called `streaming` the upstream `cacheWarming` default ([#892](https://github.com/diegopetrucci/the-last-harness/pull/892)).

### Internal

- Single-source-of-truth cleanup across code and docs: duplicated prose now points to its owner ([#911](https://github.com/diegopetrucci/the-last-harness/pull/911)).
- Point copied install facts at owning docs and make npm JSON parsing fail closed ([#906](https://github.com/diegopetrucci/the-last-harness/pull/906)).
- Share resume classification, bound leftover status readers, share discovery helpers, and drop unused session lookups ([#893](https://github.com/diegopetrucci/the-last-harness/pull/893), [#901](https://github.com/diegopetrucci/the-last-harness/pull/901)).
- Route settings reads through shared helpers, drop tip residue, share session-mirror observer bounds and snapshot envelopes, and drop unused annotate-git-diff review fields ([#903](https://github.com/diegopetrucci/the-last-harness/pull/903), [#904](https://github.com/diegopetrucci/the-last-harness/pull/904), [#905](https://github.com/diegopetrucci/the-last-harness/pull/905)).
- Share installer, wrapper, resume, primary-runtime, and subagent test fixtures, and drop stale test narration and mode labels ([#899](https://github.com/diegopetrucci/the-last-harness/pull/899), [#900](https://github.com/diegopetrucci/the-last-harness/pull/900), [#902](https://github.com/diegopetrucci/the-last-harness/pull/902), [#907](https://github.com/diegopetrucci/the-last-harness/pull/907), [#908](https://github.com/diegopetrucci/the-last-harness/pull/908)).
- Check Node requirement copies for drift, derive smoke-test prompts from the installer, and tidy install documentation ([#898](https://github.com/diegopetrucci/the-last-harness/pull/898)).
- Simplify annotate-git-diff content loading and remove unreachable image-extension checks ([#897](https://github.com/diegopetrucci/the-last-harness/pull/897)).
- Share the packaged agent roster across guidance, execution budgets, and launch telemetry, and simplify guidance directory checks ([#896](https://github.com/diegopetrucci/the-last-harness/pull/896)).
- Share subagent test fixtures, validate async artifact reads, and remove stale test narration ([#894](https://github.com/diegopetrucci/the-last-harness/pull/894)).

## [0.47.0] - 2026-11-08

### Breaking

- Node.js 22 is no longer supported. The installer and package now require Node.js `^24.22.1 || >=26.12.1` (24.x from 24.22.1, and 26.12.1 or newer); Node.js 25.x and older releases are rejected, as are Node.js prerelease/nightly builds. Upgrade Node.js, then rerun the installer.
- Subagent resume now goes through a per-session ownership record. Runs started before this release have no record and cannot be resumed; dispatch them fresh. See [One live writer per child session](docs/subagents.md#one-live-writer-per-child-session).

### What's new

- TLH now bundles the merge-risk skill for scoring PR merge risk, plus a startup tip for it.
- The installer and `tlh update` now register TLH (name, icon, launcher) in an existing Herdr.app home; opt out with `tlh.herdrApp.enabled: false`, and uninstall removes the entry it owns (and its icon file) without ever deleting unowned folders; protected app homes such as `~/.pi` are refused. See [Herdr.app integration](docs/install.md#herdrapp-integration) ([#876](https://github.com/diegopetrucci/the-last-harness/pull/876)).
- In a Rex terminal, TLH now gives the primary agent Rex's session-start context; see [Rex integration](docs/integrations.md#rex-integration).
- Bumped managed Gnosis (`gn`) to 0.5.5.
- Managed Gnosis install now fetches the release checksums concurrently with the archive download, reducing install latency.
- `/annotate-git-diff` now runs independent git lookups concurrently when opening the review window and loading file contents, reducing latency.
- `/what-consumed-my-session-limit-and-tokens` now reads session files with bounded concurrency, reducing report latency.
- `tlh sessions` now scans session files and resolves subagent child headers with bounded concurrency, reducing latency.
- Suppressed Pi's extension update changelog notices at launch; TLH keeps only its own update signals ([#861](https://github.com/diegopetrucci/the-last-harness/pull/861)).
- Hid OpenAI Codex `gpt-6.1-terra` from the model picker by default ([#861](https://github.com/diegopetrucci/the-last-harness/pull/861)).
- `/effort` Ctrl+S now saves a per-primary effort override (`tlh.primaryAgent.effortOverrides`) instead of the global default; `/reconcile` lists and resets effort-only overrides ([#866](https://github.com/diegopetrucci/the-last-harness/pull/866)).
- Refreshed the bundled Herdr and tmux terminal skills to newer upstream commits.
- Added the opt-in ticket-free Architect/no-developer workflow; see [Ticket-free Architect mode](docs/commands.md#ticket-free-architect-mode) ([#854](https://github.com/diegopetrucci/the-last-harness/pull/854)).
- Supervisor lifecycle finalization failures now persist `lifecycle.resumeBlockedReason: supervisor_lifecycle_failure`, show resume as unavailable, and permanently reject resume and cancel for that run to avoid duplicate or unowned work; ordinary failed runs remain revivable.
- Subagent calls now run detached in the background by default in interactive TUI and RPC sessions; pass `async: false` to await the terminal result. One-shot print/json runs such as `tlh -p` still await unless `async: true` is passed.
- `parallel.maxTasks` now supports values from 1 through 8; larger configured values are bounded to 8 to preserve the 16 MiB status/terminal-evidence envelope.
- Single and parallel subagent tasks accept explicit `ticket` IDs. TLH validates and prefetches each ticket in the child cwd, injects its exact body under `## Ticket <id>`, and persists only the per-child ID across status, results, pause, and resume.
- Every subagent instance now has its own role budget measured as active time, for awaited and detached runs alike. Pauses (supervisor, interrupt, human or architect intervention) keep the same lineage and remaining budget, resume preserves consumed runtime even after successful completion, and a budget-exhausted instance is poisoned: it cannot be resumed and its result and status omit resume hints. There is no shared dispatch ceiling; `execution.maxRunTimeMs` is preserved in config but ignored with a one-time warning, and `maxExecutionTimeMs: false` is diagnosed and replaced by the bounded default without rewriting user config. Active runtime is checkpointed durably about every 30 seconds, so recovery after a hard runner kill can undercount by at most one interval, and malformed persisted accounting rejects the continuation instead of resetting the budget. Historical run-ceiling metadata remains readable.
- Subagent model fallback now dispatches exact ordered candidates and retries only classified transient provider failures; model identity, thinking suffixes, and fallback history remain visible across runs and resumes.
- Recognized stored subagent effort is forwarded unchanged by TLH's defaults layer, including for unavailable or capability-unknown models. Pi validates the suffix and surfaces unsupported model arguments as non-transient failures; only syntactically invalid effort values are omitted with truthful warnings. Effective argv attempts are deduplicated and recorded precisely.
- Removed fuzzy, catalog, and availability-based model resolution/filtering from subagent fallback dispatch. Candidates are forwarded deterministically, and invalid model arguments stop as non-transient failures instead of triggering another candidate.
- Detached async completions now deliver one fixed-shape notification immediately per run, with artifact paths before bounded summaries and A1c facts; live awaited owners consume their completions privately, while artifacts left without an owner remain recoverable.
- Unreadable, invalid, or oversized async `status.json` files are retried once and then reported without automatic remediation; inspect and explicitly repair or undo the file and its sibling artifacts manually. Existing `<tempRoot>/quarantined-async-subagent-runs/` directories are no longer scanned; after preserving needed evidence, remove them manually if desired, and note that the new runtime never auto-deletes them.
- All thirteen packaged agents (four primaries and nine minor roles) now include explicit MCP gateway policy text. Primary agents and `developer` may use the generic `mcp` gateway within their authorized scope; `test-runner` is the intentional exception — it may invoke assigned MCP validation steps that change external server state, but only in the exact order and shape supplied by its final-validation ticket; all other minor agents restrict MCP to read-only research or inspection and must escalate uncertain side effects to the architect.
- In RPC mode, TLH now publishes its subscription usage footer segment as the `tlh-usage` extension UI status (cleared with `undefined`) so hosts such as tlh-gui can render it; the docs also list the existing `fast` status key; see [docs/commands.md](docs/commands.md#usage-and-rpc-status-for-hosts).
- `/annotate-last-message N` annotates an earlier reply; `N` counts completed text replies, and `1` (the default) is the latest.
- Refreshed the `/annotate-last-message` window: each line has a note button, Esc with notes needs a second press to discard, Esc inside an inline note closes only that note, and Cancel/Submit show their shortcuts.

### Fixed

- The annotate-git-diff review window is now closed when it reports a protocol error, so a malformed host message no longer leaves an unresponsive window open alongside a second one.
- Notify now re-checks active background jobs when a re-armed settle timer fires, so jobs restarting during the debounce no longer produce a false finished notification.
- Provider auth-health now keeps a run-level reauth-required observation over an older in-flight probe, and credential preflights that finish after session shutdown no longer notify or alter throttle state.
- A discarded stale healthy credential preflight no longer clears reauth throttle or notification state while the provider is still marked reauth-required.
- The installer now reports a failed interrupted-runtime-swap recovery and keeps previous-runtime and `bin/pi` backups until the replacement runtime is installed and validated.
- The installer now verifies that a TLH-created runtime's `bin/pi` resolves to the CLI in its current `lib` before reusing it, repairing a stale regular-file `bin/pi` left by an interrupted swap; migrated prefixes only get a warning.
- Uninstall's skip message for a runtime whose pi layout is missing now names the exact TLH-owned leftover paths (ownership marker, TLH manifests, install locks) that exist so they can be removed manually; nothing extra is deleted.
- Primary-agent model and thinking changes are now classified as TLH-internal per operation instead of through shared flags, so a user model selection made while TLH is applying defaults keeps its session-only intent.
- Session mirror replies no longer stay busy when a tree operation begins after a completed compaction but before its deferred release runs; unfinished and `willRetry` compactions still block.
- Subagent continuation advance now retries lifecycle lock exhaustion a small bounded number of times, so a briefly held lock no longer aborts gate rejection or fails a resume after a successful spawn.
- Subagent continuation gate rejection now retries lifecycle lock exhaustion, and continuation advance now retries generation conflicts iteratively instead of recursing, so sustained contention cannot overflow the stack.
- Fixed the session mirror observer reporting idle while the agent was active when lifecycle events arrived faster than queued markers drained.
- Concurrent resumes of one subagent run no longer start two writers on one session. The runner takes an exclusive session lease, and resume refuses retired, held, abandoned, record-less, corrupt and unreadable sessions with distinct messages and no resume hints (#829, #823, #874).
- Resuming an older run ID can no longer bypass cumulative runtime, role-timeout retirement or the 80% context block, and retirement survives lifecycle-directory cleanup (#829, #830).
- A subagent run whose runner died without a clean finish, or whose session file was never written, is no longer advertised as a resumable pause.
- Restored Herdr panes now relaunch the same TLH session instead of a plain shell; see [docs/integrations.md](docs/integrations.md) ([#864](https://github.com/diegopetrucci/the-last-harness/pull/864)).
- The footer's extension status line (e.g. `MCP: 0/2 servers`) now renders dimmed like the other footer lines.
- Declared npm `allowScripts` so only `glimpseui`'s native-window postinstall runs, avoiding npm 11.20 blocked-install-script warnings.
- `/annotate-last-message` no longer clips the bottom of long assistant messages; the message panel is now a flex column so its scroller fits below the header.
- Held profiles on an older TLH-managed exact pre-v5 MCP adapter pin now advance to 2.36.0 during install/update (still held from v5), so Pi 1.3.0 stops warning about host packages in adapter dependencies.
- Subagent runners now keep a child's process group tracked until post-exit cleanup settles, so an abort after the leader exits no longer leaves SIGINT/SIGTERM-ignoring descendants alive (#828).
- Async subagent completions are no longer stranded when another tlh session's result watcher briefly holds the shared result claim: foreign-session watchers skip artifacts they do not own, and the owner retries a contended claim. (#851)
- Awaited subagent runs no longer appear a second time in the async subagent widget; only detached async runs are listed there (#848).
- Explicit subagent interrupt, steer, resume, and status by id now require the owning parent session and fail closed; id-prefix lookup and interrupt-all are scoped to the caller's own runs (#826).
- Aborting an awaited subagent right after it starts could leave its run permanently `running`; the runner now installs its signal handler before its first status write.
- Durable subagent revival now requires the owning parent session; ownerless, foreign or conflicting-owner runs are rejected before any side effect (#822).
- Interrupting a run keeps its owner pid until child cleanup is proven, so a paused run cannot be resumed onto a still-live source session.
- `/annotate-last-message` keeps a fenced code block in one section across blank lines and no longer creates an empty section for a horizontal-rule-only block.
- Subagent run status writes no longer bypass the lifecycle lock: the lock-exhaustion fallback only writes while holding the lock, and continuation gate rejection now persists through a generation-checked locked transition, preserving newer committed states.

### Changed

- Bumped the bundled `pi-mcp-adapter` pin from 5.0.1 to 5.0.2: servers that launch Xcode's MCP bridge (`xcrun mcpbridge`) now default to no idle timeout, so Xcode's "Allow agent to access Xcode?" prompt is not repeated after idle shutdown (an explicit per-server `idleTimeout` still wins).
- Bumped the bundled Pi runtime from `1.3.0` to `1.5.0` (via `1.4.0`). TLH behavior and defaults are unchanged; review evidence is in the upstream-sync inventory ([1.5.0](https://github.com/diegopetrucci/the-last-harness/blob/c3d2da9a/docs/upstream-sync-inventory.md#historical-pi-150-review-evidence), [1.4.0](https://github.com/diegopetrucci/the-last-harness/blob/c3d2da9a/docs/upstream-sync-inventory.md#historical-pi-140-review-evidence)) and provider-backed checks remain pending ([#861](https://github.com/diegopetrucci/the-last-harness/pull/861)).
- Refreshed bundled extension pins: `pi-fast` 0.1.6 → 0.1.11, `pi-anthropic-auth` 3.4.2 → 3.4.3, `pi-mcp-adapter` 5.0.0 → 5.0.2, `pi-web-access` 0.29.2 → 0.29.3, `pi-inline-bash` 0.1.11 → 0.1.14, `pi-context-inspector` 0.1.15 → 0.1.17, `pi-dirty-repo-guard` 0.1.11 → 0.1.13, and `pi-quiet-tools` 0.1.14 → 0.1.15. `pi-fast` 0.1.10 added `/ultrafast` for eligible direct OpenAI API-key `gpt-6-astra` requests and changes direct OpenAI ChatGPT OAuth Fast requests from `service_tier: "fast"` to `service_tier: "priority"`. `pi-fast` 0.1.11 adds Anthropic Fast mode through the request `betas` list instead of rewriting the `anthropic-beta` header, so Pi's own betas are preserved. `pi-mcp-adapter` 5.0.2 defaults Xcode `mcpbridge` servers to no idle timeout (an explicit per-server `idleTimeout` still wins), avoiding repeated Xcode access prompts. `pi-inline-bash` 0.1.14 and `pi-dirty-repo-guard` 0.1.13 honor session abort signals, and the guard's `git status` check now times out after 15 seconds. `pi-quiet-tools` 0.1.15 accepts string/numeric `read` offset and limit values when showing line ranges.
- Refreshed the shipped `monaco-editor` dependency from 0.56.0 to 0.57.0.

### Removed

- Removed disabled primary-agent mode; saved `disabled` selections (settings or sessions) now fall back to architect with a warning — fix with `/switch-primary-agent default architect`.
- Project-local `.tlh/defaults.json` model/thinking defaults are no longer loaded; embedded agents re-resolve and re-trust the fixed `.tlh/agents/custom/<UPPERCASE-SLUG>.md` file on dispatch, resume, steer, and interrupt instead of using session snapshots; mixed embedded/ordinary dispatch no longer forces project `agentScope`, so the requested scope applies to ordinary targets.
- Removed capability filtering from subagent model-argument dispatch. The defaults layer and runtime now forward recognized effort suffixes unchanged, while Pi remains responsible for rejecting unsupported model arguments as non-transient failures.
- Removed the subagent acceptance contract, report parsing, role overrides, and verdict rendering. Terminal lifecycle facts now provide bounded execution evidence without judging task completion; historical status records remain readable and transcript text is preserved.
- Retired the completion guard, task-intent classifier, and bash mutation/failure heuristics. Legacy `completionGuard` frontmatter and settings keys are ignored; the subagent runtime doctor calls out occurrences found in settings and canonical packaged-agent discovery, while embedded project-agent definitions are not scanned. Remove legacy keys manually when convenient.
- Removed the retired `control.failedToolAttemptsBeforeAttention` control. Install, update, and `tlh doctor --repair` remove that legacy persisted key from valid isolated-profile configuration while preserving unrelated control values.
- Removed completion batching, grouped-notification sizing, and layered completion TTL dedupe. The result watcher now owns detached delivery through one persisted artifact claim.
- Removed aggregate active-run rendering and its status view; inspect each run with `subagent({ action: "status", id: "..." })` instead.
- Retired `toolBudget` frontmatter/settings and runtime soft-nudge/hard-block behavior, including the `tool_budget_blocked` termination reason. Install/update, `tlh doctor --repair`, and mutating `tlh defaults enable|disable` commands scrub the exact obsolete `subagents.agentOverrides.*.toolBudget` keys while preserving unrelated settings; read-only defaults commands do not write settings.
- Removed the subagent depth limit (`maxSubagentDepth`, `PI_SUBAGENT_DEPTH`/`PI_SUBAGENT_MAX_DEPTH`; stale values are ignored and `maxSubagentDepth: 0` no longer disables dispatch) and the retired nested-directory cleanup ([#870](https://github.com/diegopetrucci/the-last-harness/pull/870)).

### Internal

- Made the installer smoke stage-0 tracking fake `curl` lock-free to fix ubuntu-26.04 CI failures.
- Extended the pinned skill audit in the dependency-bump prompt to all five bundled skills (adds Show-me and Merge-risk).
- Made the subagent result watcher transport mode (native watch, restart wait, polling, stopped) an explicit local state union and removed the shared `watcherRestartTimer` slot.
- Fixed temporary-root inspection false successes and removed proven-unused subagent, extension, and installer code while moving meaningful tests onto live paths.
- Removed the union-merge Gnosis conflict guidance from `AGENTS.md`; Gnosis 0.5.5 keeps entries sorted by ID and warns on duplicates.
- Refreshed four contributor-only lint/type dependency pins: `@oxlint/plugins` and `oxlint` 1.90.0, `oxfmt` 0.75.0, and `@types/node` 26.6.6.
- The root test runner now scrubs ambient `PI_SUBAGENT_*`/`PI_SUBAGENTS_*` variables so running tests inside a TLH subagent shell no longer flips runtime paths (#825).
- Added a contributor-only `mise.toml` that selects Node.js 26 inside this checkout; it is not shipped in the npm package.
- The test process-liveness probe now treats a `/proc/<pid>/stat` read that fails with `ENOENT`/`ESRCH` after a successful `kill(pid, 0)` as the process being gone, fixing a reap-race flake in detached-child cleanup tests ([#865](https://github.com/diegopetrucci/the-last-harness/pull/865)).
- The subagent mock-pi test helper now keeps its 500ms force-exit cap only on Windows and uses 10s elsewhere, so large async pipe writes (e.g. on macOS) are no longer truncated before the parent reads them ([#872](https://github.com/diegopetrucci/the-last-harness/pull/872)).
- The 0.46.0 acceptance quiet-cached-diff fix and project-agent snapshot-release-on-launch-failure fix do not apply to this runtime: the acceptance contract and project-agent snapshot/rebind machinery are retired here. The 0.46.0 stale-run reconciler recovery of stopped runs under the lifecycle lock also does not apply: the reconciler here does not repair stopped runs, and every status write for stopped or paused runs already goes through the lifecycle-locked owner.

## [0.46.0] - 2026-10-20

### Added

- TLH's OSC 7501 root record now carries a `msg` (compaction, session name, subagent count, prompt title, or first error line), and each active background subagent gets a child record (`id=subagent/<runId>`, `title` = agent names, cleared on removal, capped at 32). Prompts, assistant output, and subagent task text are never sent. `progress`, `kind=auth`, feature detection, and a root `title` are intentionally unsupported.

### Fixed

- Launch and model-list lookups are faster: context-cap policy no longer rescans its tracked models once per model.
- Fresh installs again batch-install pinned npm default extensions before the critical quiet-tools install, so they no longer install one-by-one on first launch.
- Uninstall now accepts installer-compatible symlinked HOME/ancestor aliases while retaining canonical path and profile safety guards.
- Normal Pi path guards now recognize existing case aliases on case-insensitive filesystems without folding distinct case-sensitive paths.
- Uninstall preserves an unmarked agent dir after a late install failure while still cleaning independently owned runtime and managed-wrapper artifacts, with an actionable warning and nonzero status.
- First-time private runtime provisioning now checkpoints affirmative ownership before staged swaps, so failed or interrupted retries remain safe without adopting unmarked prefixes.
- TLH settings readers and writers now accept a leading UTF-8 BOM while preserving malformed-file guards and unrelated settings.
- Session-mirror reply receipts now distinguish pre-injection expiry from post-injection unconfirmed outcomes and accept persisted completion within confirmation bounds.
- Non-UI session-mirror replies now retain only a revocable active-session idle capability, so context garbage collection preserves valid idle checks.
- Session-mirror reply busy and compaction latches now clear only after idle tree/compaction completion, including cancelled and failed manual compactions.
- Trusted embedded project-agent tool declarations now reject `.ts`/`.js` extension-path aliases at scan, snapshot, and execution boundaries while ordinary agent extension tools remain supported.
- `check-package-versions` now fails when the Pi version recorded in `config/pi-runtime/package-lock.json` (the `node_modules/@earendil-works/pi-coding-agent` entry or the root dependency) drifts from the managed Pi pin. [#760](https://github.com/diegopetrucci/the-last-harness/issues/760)
- Interrupt and pause-all now use the file-based inbox without signalling persisted runner PIDs.
- The `tlh` wrapper now refuses dangling symlinks and non-file entries without `--force` and writes its temporary file exclusively.
- `tlh doctor --repair` now preserves pinned, branch, and local TLH package sources while repairing isolated settings drift.
- `tlh update` keeps user-set filters on the TLH package entry.
- `tlh defaults enable mcporter` no longer drops native MCP while the adapter stays filter-disabled.
- The MCP adapter startup check now detects a stale cached adapter for `tlh-vX` git tag selections.
- The footer cost and session-limit report now include `cache_warm`, tool-result, and compaction/`branch_summary` spend, matching upstream Pi.
- `/tokens` counts each subagent once and includes compaction/`branch_summary` spend.
- Header lines no longer exceed the terminal width.
- `annotate-git-diff` now handles non-ASCII, space, and tab filenames and file-type changes.
- `annotate-git-diff` now isolates shell startup output from Git name-status and binary revision data.
- Diff reviews now keep POSIX filenames containing backslashes inside the repository boundary when loading text and binary working-tree content.
- Subagent abort now escalates to `SIGKILL` when the child ignores `SIGTERM`, the result watcher rescans after a restart, and resume releases its reservation when project-agent retention fails.
- The stale-run reconciler now recovers stopped runs under the lifecycle lock.
- Async resume now waits for paused source ownership to stop before reusing its session.
- Subagent session analysis now merges telemetry in transcript order.
- Acceptance checks now use Git's quiet cached-diff exit status, so branch and color settings do not make clean work appear staged.
- Async parallel planning now preserves inherited model provenance, so out-of-scope agent defaults and parent models warn without weakening explicit scope rejection.
- Async project-agent launches now release retained snapshot references on preparation or launch failure without dropping successful or resumable runs.

### Changed

- Hid more superseded Anthropic (`claude-haiku-5-5`, `claude-sonnet-5-5`, `claude-opus-4-8`, `claude-opus-5`) and OpenAI Codex (`gpt-5.5`, `gpt-5.6-sol`, `gpt-5.6-terra`, `gpt-6-luna`, `gpt-6-sol`) models from the model picker by default.
- Bumped the bundled Pi runtime from `1.2.0` to `1.3.0`. Inspection found Kimi Code now uses Chat Completions and custom `models.json` base URLs require `/v1`; OpenAI GPT-6 thinking-level cache retention applies to API-key access, not the OpenAI Codex subscription provider. Pi's provider-ambiguity resolution and resumed-session active-tool restoration are covered by permanent deterministic/isolated regression suites; provider-backed release-tier checks remain pending. TLH keeps its model defaults, context caps, MCP/OSC policy, and user-configuration boundaries unchanged.
- Install and update now keep TLH's pinned `gn` and `tk` in the isolated profile `bin` up to date: the managed copies are reinstalled whenever the shipped pin differs from the recorded `tlh.gnosis.installedVersion` / `tlh.tickets.installedSha256` (upgrade or downgrade) or no record exists, instead of adopting an existing `PATH` copy. `PATH`/Homebrew binaries are never modified and are used only as a fallback if the managed install fails. A `tk` chosen explicitly with `tlh tickets enable --install-path` is recorded as `tlh.tickets.installPathSource: "user"` and preserved across updates while it validates. [#787](https://github.com/diegopetrucci/the-last-harness/issues/787)
- TLH now ships `compaction.reserveTokens: 49152` as a packaged default (inserted only when absent, recorded with a `tlh.compactionReserveTokensManaged` marker) to mitigate compaction summaries hitting the token cap on reasoning models. Auto-compaction triggers about 32,768 tokens earlier; see [`docs/install.md`](docs/install.md#compaction-reserve-default). [#785](https://github.com/diegopetrucci/the-last-harness/issues/785)
- The architect no longer creates a branch before launching a worker when working in a fresh worktree, including one on `main`/`master`.
- The primary/non-child context cap is raised from 300k to 350k so auto-compaction triggers at about 301k with the 49,152 `compaction.reserveTokens` default; the developer child 272k ceiling is unchanged.
- Removed the unused `tasks[].count` parameter from the subagent tool; passing it is now rejected with an error. List each parallel task explicitly.
- All enabled primary agents (Architect, Rush, Product, Bug-Hunter) can now start and manage explicitly requested trusted `embedded.<slug>` project agents; disabled mode can start them but not resume or steer them. [#330](https://github.com/diegopetrucci/the-last-harness/issues/330)

### Internal

- `check:startup-performance` now times TLH's own header/footer frame (not Pi's first frame) and its PTY bridge sets a window size and answers terminal startup queries.
- Corrected current context-cap guidance to the implemented 350k primary cap and role-specific child windows.
- Fixed a flaky `tlh doctor ignores RTK executables on PATH` test that matched random temp-path suffixes.
- Generated `.js` twins now carry a generated-file header pointing at their TypeScript source.
- Removed `docs/subagents-history`; provenance lives in `docs/subagents.md` and git history.
- Fixed the `module.register()` deprecation warning printed by the subagent test loader.
- Added a fast-checks section to `VALIDATING.md`.
- Added a nested `extensions/subagents/AGENTS.md` with subagent-specific contributor guidance.
- Changelog policy: every PR gets an entry, with contributor-only changes under `### Internal`.
- Removed production exports that only tests used (project-guidance/agent-definition/health/control-channel wrappers, session-mirror sink size aliases, and the unused `nudge-texts` module); tests now use live paths.
- `check-package-versions` now fails on `package.json`-vs-lockfile pin drift, and CI `node_modules` cache keys include `package.json`.
- Removed test-only script exports (`extractSubagentCorrelations`, `isRepositoryRelativeTimingFile`, `hasTlhHeader`/`hasTlhFooter`) and unused or module-internal extension/test-helper exports; tests now use the live APIs.
- Docs now state each fact once in an owning doc (ownership table in CONTRIBUTING.md), drop version numbers from prose, and `npm run validate` checks internal Markdown links and anchors.

## [0.45.0] - 2026-10-14

### Fixed

- Project-agent (`embedded.<slug>`) dispatch, resume, and steer now check the session UUID that TLH stamps on project-agent snapshots instead of the session file path, so they are no longer always rejected in persisted sessions. [#782](https://github.com/diegopetrucci/the-last-harness/issues/782)
- The collapsed foreground subagent card now aligns the live-detail hint with the mode or agent name instead of the detail column, keeping it as the last line for both single and parallel/chain runs.
- Background subagent completions and async control notices no longer add a synthetic `[tlh] …` user message. They now wake an idle session natively with Pi 1.2.0's `triggerTurn`, so the wake turn keeps TLH's system prompt and the transcript no longer shows an extra user turn. [#470](https://github.com/diegopetrucci/the-last-harness/issues/470), [#468](https://github.com/diegopetrucci/the-last-harness/issues/468)

### Changed

- Bumped the bundled Pi runtime from `1.1.0` to `1.2.0`. Pi's `before_agent_start` now also runs for extension-triggered turns, so MCP adapter auth/UI turns keep TLH's system prompt; Pi now validates keybinding values at startup and applies theme validation earlier in startup (TLH's packaged theme passes and its `$schema` URL is updated); and the `@earendil-works/chord` dependency is dropped from the private runtime. TLH's child policy, generic MCP gateway, and terminal activity contracts are unchanged.

## [0.44.0] - 2026-10-12

### Added

- `tlh version [--json]` reports read-only, machine-readable install information (`schemaVersion` 1: TLH and Pi runtime versions, update track, ref, repo, and profile directory) for external tools such as tlh-gui. See [`docs/commands.md`](docs/commands.md#tlh-version) and [#746](https://github.com/diegopetrucci/the-last-harness/issues/746).
- TLH now emits an **OSC 7501 Program Status** sequence during interactive sessions, reporting states `working`, `blocked`, `done`, `idle`, and `error` with `app=tlh`. `done` is reported when a run settles normally; `idle` is reported before any run settles in the session, or when a run is cancelled, including cancellation during an automatic retry delay when Pi's native `agent_settled.aborted` metadata overrides the failed attempt [#748](https://github.com/diegopetrucci/the-last-harness/issues/748); `error` is reported when a run settles after failing without a retry; `blocked` is reported while a blocking UI prompt is open and takes precedence over `working` (`blocked` carries `kind=permission` for confirmation prompts or `kind=question` for other prompts). The sequence is only sent to an interactive TTY; unsupported terminals ignore it. Opt out with `TLH_PROGRAM_STATUS=0`. The Herdr and cmux bridges remain active until those integrations consume OSC 7501 directly (see [#747](https://github.com/diegopetrucci/the-last-harness/issues/747)).
- The `tlh` wrapper defaults `PI_PROGRAM_STATUS=0` to keep Pi 1.1.0's native OSC 7501 emitter off while TLH's effective-activity reporter remains the root owner. Set `PI_PROGRAM_STATUS=1` to re-enable Pi's emitter; deliberately pair it with `TLH_PROGRAM_STATUS=0` when transferring root ownership to Pi. See [#748](https://github.com/diegopetrucci/the-last-harness/issues/748).

### Fixed

- Subagent single and parallel async widget job blocks, foreground results, and completion notifications now align ticket, child-location, activity, status/preview, and hint lines in one detail column. Parallel job blocks and multi-result lists show one live-detail hint instead of one per running agent, and the multi-job async list shows a single hint for the whole list.
- Subscription usage no longer silently drops footer redraws when `model_select` or `turn_end` delivers a fresh `ExtensionContext` instead of the one that registered the render callback. [#769](https://github.com/diegopetrucci/the-last-harness/issues/769)
- A leftover `subagents.agentOverrides` `systemPrompt` is now ignored, matching other unknown override keys. That field was validated and then dropped. Invalid `toolBudget` overrides fail when settings load, and a project-scoped agent list includes load warnings for canonical packaged roles.
- `/toggle-context-cap` now refuses to write when `settings.json`, `tlh`, or `tlh.contextCap` is not a JSON object, instead of throwing or saving a corrupted settings file.
- Explicit `--model` and `--thinking` launch flags now win over persisted primary-agent overrides and packaged defaults for the launch session. Previously, `applySessionStart` would replace the CLI-resolved model and thinking level with the active primary's stored or bundled defaults, causing RPC hosts (such as tlh-gui) that spawn `tlh --model M --thinking T` and verify the active model to fail.
- The `/annotate-git-diff` file-tree error mark, comment popover, and save button now pick up the review palette. Those controls were using class names Tailwind v4 does not generate.
- Session names now propagate to the terminal title (`tlh - <name> - <cwd basename>` when named, `tlh - <cwd basename>` when unnamed) and to Herdr as a pane metadata title, fixing a regression where TLH's title branding dropped session-name awareness.
- Async status reads now reject non-regular artifacts without blocking or following path replacements.
- The `/annotate-git-diff` review window now configures Monaco's inlined AMD loader with an absolute base URL for `about:blank` WebViews and excludes locale packs from the inlined runtime.
- Pinned default npm extensions no longer drift to newer versions after later extension changes when the TLH profile path contains a symlinked directory (such as `/tmp` on macOS).
- Subagent thinking phrases no longer flicker on fast-turning agents; they now rotate on a steady 8-second cadence instead of changing every turn.
- Subagent timeout results and status now distinguish permanently exhausted role budgets from recoverable pauses, preserving resume guidance only when continuation remains safe.
- Retired shared execution-limit keys and legacy `false` role overrides are ignored with bounded fallbacks, while existing user configuration remains untouched.

### Changed

- Updated the bundled `developer` Anthropic default to `claude-sonnet-5-5` at medium effort.
- Raised TLH's reversible primary and other non-child context cap from 200,000 to 300,000 tokens; canonical developer children continue to use a 272,000-token ceiling and other child roles retain native windows.
- Updated Anthropic defaults for `test-runner`, `diff-summarizer`, `librarian`, `repo-scout`, and `web-scout` to Claude Haiku 5.5; `test-runner` remains at low effort and the other four use medium effort.
- Bumped the bundled Pi runtime from `1.0.4` to `1.1.0`. Pi now provides a native OSC 7501 writer, tool-policy modifiers, richer tool/settlement metadata, and MCP/auth lifecycle improvements; TLH keeps its effective-activity root writer, private runtime ownership, child policy, generic MCP gateway, and terminal activity contracts unchanged.
- Bumped the bundled Pi runtime from `1.0.3` to `1.0.4`. Pi 1.0.4 adds `*` patterns to `--tools`/`--exclude-tools`, `--no-mcp` for single-run MCP disablement, a codemode fix for `tools.read()` on images, and several MCP and provider fixes. Runtime behavior for TLH users is unchanged: mcporter remains the MCP adapter and `-builtin:mcp` remains active in isolated settings.
- Install and update no longer clean up settings left by extensions retired in v0.34.0 or earlier (context-cap, oracle, rtk, intercom, fff, and subagents opt-outs in `tlh.disabledDefaultExtensions`; `tlh.gnosis`, `tlh.rtk`, and `subagents.disableBuiltins` keys). Leftover values from those versions are now silently ignored. Package-level force-removal for the same retired extensions is unaffected.
- Bumped bundled defaults: `pi-fast` `0.1.4` → `0.1.6`, `pi-anthropic-auth` `3.3.2` → `3.4.2`, `pi-web-access` `0.10.10` → `0.29.2`, and `pi-context-inspector` `0.1.13` → `0.1.15`. The web-access fork now exposes only its Exa-backed three-tool surface, without curator/search commands, alternate providers, GitHub/PDF/video/browser workflows, or a bundled skill; migrate supported isolated settings manually as described in [docs/web-search.md](docs/web-search.md).
- Bumped the bundled Pi runtime from `0.87.1` to `1.0.3`, adding Anthropic capacity-error retries and provider fixes. Pi sessions now start in fullscreen TUI mode by default; to keep normal terminal scrollback set `tuiMode` to `"regular"` via `/settings` → **TUI mode**, `~/.the-last-harness/agent/settings.json`, or `--tui-mode regular`.
- **Pi 1.0.3: Azure provider rename.** If you use Azure OpenAI, rename the provider key from `azure-openai-responses` to `azure` in your `auth.json`, `models.json`, and `settings.json`; the old key is no longer recognized by Pi. TLH itself writes no Azure configuration.
- **Pi 1.0.3: Home/End keybinding change.** In fullscreen TUI mode, Home and End now always move the editor cursor to line start/end. Scrolling to the top or bottom of the transcript has moved to Ctrl+Home and Ctrl+End (`tui.altScreen.top`/`tui.altScreen.bottom`).
- TLH's packaged default theme is now Pi's terminal-adaptive `system` theme when no theme is set in the isolated profile; existing explicit theme values (including `the-last-harness`) are preserved by normal install and `tlh update`. Running `tlh update --force` or `bash install.sh --force` resets it to `system`.
- `typebox` is no longer a runtime dependency of the TLH package: it is pinned as an exact dev dependency and declared as a `"*"` peer dependency because Pi provides it to extensions at runtime.
- Updated the bundled OpenAI Codex defaults: Architect, Product, and Bug Hunter now use GPT-6.1 Sol at medium effort (was GPT-5.6 Sol at high); Rush now uses GPT-6.1 Sol at low effort (was GPT-5.6 Luna at medium); code-reviewer now uses GPT-6.1 Sol at medium effort (was GPT-5.6 Sol); and Contrarian now uses GPT-6 Astra at medium effort (was GPT-5.6 Sol at high). Oracle remains on GPT-6 Astra at medium effort, while all other packaged OpenAI Codex, Anthropic, xAI, and OpenRouter defaults remain unchanged.
- Bumped the bundled `mcporter` extension (`@diegopetrucci/pi-mcp-adapter`) from `2.11.0` to `2.36.0`. It adds MCP Tasks with progress and cancellation, enabling and disabling servers from the `/mcp` panel, more reliable OAuth and bearer-token reconnection with secure credential storage, and a faster, ~150MB smaller default-extension install because it no longer bundles its own copies of Pi's libraries.
- Bumped the bundled `mcporter` extension from `2.36.0` to `5.0.0`. Version 5 reads Pi-native `mcp.json` files and ignores adapter-only fields in them. Fresh installs get `5.0.0`; a profile that already selects a pre-v5, custom, unresolved, or ambiguous adapter is held rather than silently advanced until it is migrated with `tlh defaults migrate-mcp` (see `docs/mcp.md`).
- Documented the guarded v5 MCP rollout and preview-first migration transaction, including explicit acknowledgement, selected-project/ancestor limits, byte-preserving JSONC handling, rollback ownership, and SDK cache/cold-start caveats. `tlh doctor` now recognizes adapter-owned config files and reports sanitized MCP adapter cutover state without repairing or exposing config values.
- TLH now persists `-builtin:mcp` in isolated settings while bundled `mcporter` is enabled, so the adapter owns `/mcp` without Pi's built-in-extension replacement warning. TLH records ownership only when it inserts the exclusion; pre-existing unmarked exclusions remain user-owned. Disabling or opting out `mcporter` removes only a TLH-owned exclusion and clears its marker, while enabling it restores the exclusion only when absent.
- Async activity rehydration now skips the machine-global run-directory scan in subagent child processes, reducing child startup overhead while preserving live async event handling.
- Bundled async restore now publishes one exact-session snapshot for TLH activity tracking, avoiding a duplicate parent startup scan while retaining a fallback when bundled restore is unavailable.
- TLH launch time should be ~25/30% faster.
- Opus 5.5 is the default for many things, now.
- The private Pi runtime is now installed via `npm ci` from a TLH-shipped lockfile in `config/pi-runtime/`, keeping Pi's dependency graph pinned even when upstream stops shipping a shrinkwrap; existing runtimes are reinstalled once from the lockfile on the next `tlh update` or fresh install, a failed install preserves the previous runtime, and `tlh doctor` warns when the runtime does not match the shipped lockfile.
- Restored `pi-quiet-tools` as a mandatory, always-on, renderer-only default at the verified `0.1.14` source; historical `quiet-tools`/`compact-bash` opt-outs no longer apply, while Ctrl+O and per-row expansion retain native full output.

### Removed

- Removed the `DUMB ZONE` footer warning that appeared after context usage exceeded 200,000 tokens.
- Removed TLH's custom `/review` command and interactive picker; automatic architect review remains.
- Retired the bundled Pi Voice/Transcribe defaults. Updates remove only entries whose TLH ownership is recorded in default-extension provenance; ambiguous legacy entries without provenance stay installed. To reinstall manually, run `tlh install npm:@earendil-works/pi-voice` (or install a specific version) in the isolated profile; downloaded models and unrelated package files are left untouched.

## [0.43.0] - 2026-09-25

### Changed

- Bumped TLH's pinned Pi runtime from `0.85.1` to `0.87.1`. Pi-native prompt-cache warming is now available and defaults to `idle` for TLH users, meaning it will keep the session alive for 30 minutes when eligible (subagents running, user pause, etc.).
- Bumped the bundled `pi-anthropic-auth` extension to `3.3.2`.
- Bumped the bundled `pi-fast` extension from `0.1.2` to `0.1.4`, adding supported direct OpenAI API models and refreshing the eligible model set.
- In Herdr/Cmux/other terminals TLH will show up, in most cases, as `tlh` instead of `pi`.
- The bundled `librarian`, `repo-scout`, and `web-scout` subagents now default to Anthropic Claude Sonnet 4.6 at medium effort.
- The bundled `code-reviewer` subagent now uses OpenAI Codex GPT-5.6 Sol at medium effort.
- Removed the visible `⎿` branch glyph from subagent activity, result, warning, and completion-notification rows while preserving their existing indentation.
- Install/update now prune only recognized Node/Bun compile-cache version-key directories inside a verified TLH-owned private runtime, preserve unexpected entries with warnings, refuse symlinked cache paths, and pre-warm the current cache with the pinned private `pi --version`; interactive wrapper launch behavior and `NODE_COMPILE_CACHE` remain unchanged.

### Fixed

- Suppressed the repeated Pi Voice setup notice shown on every session start.

### Removed

- The bundled `pi-quiet-tools` default extension is removed.

## [0.42.1] - 2026-09-16

### Fixed

- Context limits for developers are now slightly higher.
- The `developer` subagent max timeout is now 1h.
- Developers, after compaction, get told to run `tk show` again.

## [0.42.0] - 2026-09-14

### What's new

- Developer subagents now retain their assigned `tk` ticket IDs across compaction, pause, resume, and replacement without copying ticket contents into prompts.

### Fixed

- Fresh explicit acceptance contracts now override inferred levels and evidence, permit valid no-test declarations and intentional staging when requested, and preserve stricter acceptance across continuations.

## [0.41.0] - 2026-09-13

### What's new

- The test-runner agent can now use MCPs.
- When a child subagent runs in a different directory / worktree than the parent session, a line shows where.
- Added support for xAI/Grok as primary/opposite provider.
- Installing / updating TLH should be faster.
- Updated default models for the oracle, contrarian, and code reviewer.

### Removed

- Retired the non-waking `active_long_running` supervision bookkeeping and `activeNoticeAfterMs`/`activeNoticeAfterTurns`/`activeNoticeAfterTokens` controls: they had no delivery path and did not affect prompt-cache heartbeat. `needs_attention` synthetic wakeups remain actionable and can wake an idle parent, thereby ending or disarming a heartbeat gap. Install/update and `tlh doctor --repair` now remove the retired keys and notify entries and enforce `control.needsAttentionAfterMs: 180000` in valid isolated profiles, preserving unrelated config and backing up changed configs; dry runs remain non-mutating, and later installs/updates re-enforce the managed value after rollback or manual customization.

### Fixed

- Async subagent idle recovery now clears current health in foreground/background widgets without masking durable warnings or sibling health, while preserving episode-aware notice delivery and legacy status compatibility.
- Subagent reports with partial or unrecognized acceptance statuses are now preserved and treated as incomplete instead of being rejected as malformed.

## [0.40.0] - 2026-09-06

### Built-in, and custom, agents

- You can now append instructions to the system prompt of all primary agents, and subagents by creating `.tlh/agents/builtin/<ROLE>_PROMPT_APPEND.md` files.
- Create your own, custom, subagents by adding `.tlh/agents/custom/<UPPERCASE-SLUG>.md` files! See [docs/custom-subagents.md](docs/custom-subagents.md).
- Tests (tickets) are now run by a very light and quick `test-runner` subagent.
- You can now provide per-project/checkout model/thinking defaults via `.tlh/defaults.json`. See [docs/models.md § Project model/effort defaults](docs/models.md#project-modeleffort-defaults).
- Rush, Product, Bug-hunter, and Architect thinking levels are now completely unlocked. Run `/reconcile` to use TLH's defaults.
- More primary/sub agents cruft has been removed, and they're even more reliable.

### Misc

- Bumped TLH's Pi to 0.85.1. You should now be able to fully use Astra and Fable 5.1.

## [0.39.0] - 2026-08-24

### Added

- [pi-transcribe](https://github.com/earendil-works/pi-transcribe) is now bundled by default.
- TLH now also reads user `~/.claude/skills` and project `.claude/skills` directories.
- TLH now bundles the show-me skill for visual explanations with diagrams, code-shape sketches, and focused HTML artifacts.
- TLH now supports OpenRouter as a primary provider.

### Changed

- TLH installs much faster now.

### Removed

- Removed redundant `/subagent-cost` and `/subagents-fleet` commands. Use `/tokens` for the native token report and `subagent({ action: "status", view: "fleet" })` for active subagent status; `/subagents-doctor` remains available for read-only diagnostics.
- Retired full subagent tool-description mode and configuration selection; the compact description is now unconditional. Existing `toolDescriptionMode` keys are ignored, intentionally preserved by install/update, and may be manually deleted.

### Fixed

- Acceptance reports were rejected when a recorded command result carried text such as "failed as expected"; that field is now treated as free text and correct completed work is no longer reported as rejected.
- When a run's acceptance was rejected, the reason was computed but then discarded, so run status and completion notifications showed only a bare rejection. The specific reason is now shown, truncated to a readable length.
- The acceptance gate and the report-removal step could evaluate different blocks from the same output, making it possible for work to pass acceptance via an example block while the real report block was simultaneously removed. Both steps now operate on the same candidate, invalid blocks are left intact in the output, and a near-empty computed artifact is no longer written when report processing fails.
- Run status could crash when rendering a rejection reason due to malformed acceptance-ledger fields. Those fields are now parsed defensively.

## [0.38.1] - 2026-08-18

### Fixed

- Fixed async subagent widgets that could show stale activity or health warnings after continuing a run.
- Update-available warnings now reappear on every interactive launch until the release is installed.

## [0.38.0] - 2026-08-17

### Added

- At launch, TLH now shows what’s eating up your context.
- TLH now warns you if a provider you've logged in with needs you to re-authenticate.
- The `/annotate-last-message` window is now prettier because it renders Markdown and includes other niceties.
- Changing `/model`, `/thinking`, or `/effort` now asks you whether it should apply to only that session, or to all sessions.
- TLH now bundles skills for using Herdr, Cmux, and Tmux.

### Changed

- `/fast` now supports both OpenAI and Anthropic models.
- Bumped the pinned Pi runtime to `0.84.2`.
- Various improvements to how subagents look in the TUI, and how they report issues to the primary agents.
- The installer's default output is now more concise.

## [0.37.0] - 2026-08-11

### Model defaults

- `repo-scout`, `web-scout`, `librarian`, and `diff-summarizer` now use `gpt-5.6-luna medium`, instead of `gpt-5.4-mini high`.

## [0.36.0] - 2026-08-11

### Added

- When TLH ships changes in the default models/thinking levels, it now offers the user to `/reconcile` them.
- Bumped Pi to `0.84.1`.

### Removed

- Removed a lot of dead schemas, tools, code, etc. TLH is now using even fewer tokens per run.

## [0.35.0] - 2026-08-09

### Added

- While a subagent is reasoning (no active tool), the live-progress display now shows a whimsical phrase from a pool of ~200 entries.

### Fixed

- I believe Pi has a bug causing some unnecessary cache missed. We can't fix it, but we can work around it with a tiny fake message from subagents to the primary agent.

## [0.34.0] - 2026-08-07

### Added

- You can now more easily edit subagent models/effort via the built-in `/subagent-settings` command. I believe TLH offers the best defaults, but you should be able to tweak them as you wish.
- TLH now sends provider/model/effort of the session's primary + secondary agents in a single, anonymous, event at launch. Opt-out.

## [0.33.0] - 2026-08-05

### Added

- Subagent orchestration is now first-party TLH functionality: the runtime entrypoint, bundled agents, user/maintainer documentation, immutable source provenance, and Nico Bailon's exact MIT notice ship with the root package. Imported test suites live in this repository and run in CI, but are excluded from the published package.

### Changed

- Install and update now migrate TLH-managed legacy `pi-subagents` npm/git entries to the first-party runtime, preserve failed npm-cleanup ownership evidence for retry, perform guarded best-effort git-checkout cleanup, preserve provably manual entries, and refuse duplicate runtime registration when a recognized external npm/git copy remains. Local/path copies require manual removal or disabling because migration and coexistence detection cannot identify them. The first-party runtime updates with TLH rather than through `config/default-extensions.json`. The automatic disk-reclaim step (see Minor details below) handles any residual npm artefacts.

### Fixed

- Removed stale `/subagents-profiles`, `/subagents-check-profile`, and `/subagents-models` references after those commands left the imported runtime. `/subagents-fleet` is documented with the visible first-party commands, while `/subagent-cost` remains hidden from autocomplete because `/tokens` is TLH's native token report.
- Architect steering of async child runs now actually works at runtime. The 0.32.0 changelog entry claimed steering support, but `steer` was missing from the allowed action set at that time; it is now included. Steer calls require an explicit `id` and `message`; execution fields (`agent`, `tasks`, `chain`, `context`, `agentScope`) and non-integer `index` values are rejected. `rush` is blocked from `steer` outright because an opaque steer carries no `agent` field, so TLH cannot verify the steered child is not a `developer` subagent. `product` and `bug-hunter` retain opaque control only for eligible non-project runs; resume/steer of a retained or persisted project-agent run is reserved for `architect`.
- The `librarian` subagent tool budget was raised from soft 20 / hard 30 to soft 30 / hard 60 so external GitHub research tasks are less likely to end early on budget exhaustion.
- The architect cleanup guidance now spells out how to delete `tk` tickets: `tk` has no delete subcommand, so ticket files are removed directly with `rm .tickets/<id>.md` after checking for dangling dependency references.

### Minor details

- **`tlh update` now automatically reclaims disk space left behind by retired bundled extensions** ([#438](https://github.com/diegopetrucci/the-last-harness/issues/438)). After each settings merge, TLH drives the isolated Pi runtime's own `pi remove` command to uninstall each retired default extension that is absent from the merged settings and still installed on disk. This covers residue from all previously retired defaults — fff, intercom, rtk, oracle, context-cap, plannotator, librarian, and triage-comments — which together account for roughly 35 MB in a typical profile. Cleanup is always owner-driven (Pi performs the npm uninstall and computes the safe transitive-dep closure; TLH never deletes npm files by hand). A package that still appears in your settings — either because you added it manually or because a provenance check found a user-owned copy — keeps its installed files untouched. The operation is skipped entirely when settings are unreadable and is a no-op under `--dry-run`. Retired profile state directories (such as `agent/intercom/`) are also removed on update. This backfills all existing profiles on the next `tlh update` run.

### Removed

- Removed the `wait` tool (`extensions/subagents/src/runs/background/wait.ts`, 390 LOC) and all wiring: `WaitParamsSchema`/`WaitParams` from `schemas.ts`, `WaitToolConfigObject`/`WaitToolConfig`/`waitTool` config field from `types.ts`, and the `waitToolConfig` const plus `pi.registerTool(waitTool)` call from `index.ts`. Removed the `wait` section from `docs/subagents.md`. This is a user-visible removal for any non-TLH consumer; TLH could not reach the tool (TLH's primary-agent tool allowlist excludes it, no TLH agent declares it, TLH never sets `config.waitTool` or `PI_SUBAGENT_WAIT_TOOL_ENABLED`). Test deletions: `wait.test.ts` (whole file) and exactly one `it()` in `index-child-registration.test.ts`.
- Removed the `mcpDirectTools` allowlist resolver (`extensions/subagents/src/runs/shared/mcp-direct-tool-allowlist.ts`, 365 LOC) and the `mcpDirectTools?: string[]` frontmatter field threading from all call-site files: no TLH agent declares the field. **Kept**: `env.MCP_DIRECT_TOOLS = "__none__"` is still set unconditionally in `pi-args.ts`; the sentinel tells `@diegopetrucci/pi-mcp-adapter` (bundled in TLH) not to bootstrap direct MCP tools in child subagents — an unset var means "bootstrap everything configured" and would silently widen every child's tool surface. This sentinel must not be removed by a future cleanup pass.
- Removed the `agent-memory` module (`extensions/subagents/src/agents/agent-memory.ts`) and its test (`extensions/subagents/test/unit/agent-memory.test.ts`): no TLH agent declares the `memory` frontmatter field, and TLH is the only consumer. The `AgentMemoryScope` type, `AgentMemoryConfig` interface, and `memory` field are removed from `AgentConfig`; the `buildAgentMemoryInjection` call sites are removed from `execution.ts` and `async-execution.ts`.
- Removed the subagent RPC bridge (`extensions/subagents/src/extension/rpc.ts`, 384 LOC) and its tests (`rpc.test.ts`, `rpc-gate.test.ts`). The bridge let a co-installed Pi extension drive subagents over the in-process event bus via ping/status/spawn/interrupt/stop. Its `spawn` path called `executor.execute()` directly, bypassing TLH's tool-call allow-list guard — which is exactly why it shipped default-off. Nothing in this monorepo enables or references it. Removing it eliminates the possibility of a stray `PI_SUBAGENTS_RPC_ENABLED=1` or config typo silently reopening that bypass. `RpcBridgeConfig` and the `rpc?` member of `ExtensionConfig` are also removed from `types.ts`.
- Removed the per-execution `Tlh.Agent.used` signal; `Tlh.launched` now answers the same questions at lower event volume.
- The **fff (`npm:@ff-labs/pi-fff`)** extension has been removed.

## [0.32.0] - 2026-08-03

### Added

- In the footer, TLH now shows how much context MCPs are consuming.

### Changed

- Bumped the bundled critical `pi-subagents` default extension pin from `npm:@diegopetrucci/pi-subagents@0.31.12` to `npm:@diegopetrucci/pi-subagents@0.31.14`, delivering the max thinking level fix so the `:max` thinking badge renders correctly.

### Model defaults

- The `developer` subagent now defaults to `gpt-5.6-luna max` for OpenAI, `sonnet-4-6 medium` for Anthropic.
- The Architect, Product, Bug-hunter, `code-reviewer`, `oracle`, and `contrarian` now use `opus-5.0 high` for Anthropic, `gpt-5.6-sol high` for OpenAI.
- All 12 bundled agents now declare thinking levels independently per provider instead of sharing a single level.

### Removed

- Removed RTK from TLH (see [this analysis as to why](https://www.stet.sh/blog/gpt-56-token-saving-modes)).
- Removed the pi-intercom dependency. The little we used of it is now folded into pi-subagents. This also reduces how many tokens TLH consumes.

### Fixed

- Installing TLH from `main` no longer fails npm peer-dependency resolution; repository tooling now consistently uses the TypeScript version supported by `typescript-eslint`.
- Subagents now have two timeout caps: a soft one at ~4m30s where the architect checks on them, and a hard one with a bigger timeout that pauses them. They also support steering, and have tighter system prompts. This should make them much more responsive.
- TLH now works a bit better with Herdr.

### Other minor things

- `/tokens` now reports median observed wall-clock latency per tool alongside the existing cost and token data. Latency is the interval between the recorded call and result events and includes any queueing or paused-run time.
- `/annotate-last-message` now sends submitted feedback directly to the agent as a follow-up message instead of appending it to the TLH editor buffer.
- `/annotate-git-diff` now sends review feedback to the agent when you click Submit. Closing the review window with unsent comments still appends a recovery draft to the editor instead of sending, so an accidental close cannot trigger an agent turn.
- Bumped the bundled Pi to `0.83.0`.

## [0.31.0] - 2026-07-27

### Changed

- The currently worked on `tk` ticket now shows in the footer.
- Bumped Pi to 0.82.1.

## [0.30.0] - 2026-07-24

### Added

- [Experimental] TLH can now run trusted custom embedded subagents from user-owned markdown definitions after you opt into the `embedded-subagents` experimental flag.
- New `/what-consumed-my-session-limit-and-tokens` command that generates and opens a local, private HTML report attributing token consumption across all TLH sessions (including subagent child sessions, across every project) within the current provider session-limit window (Anthropic 5-hour or OpenAI Codex session window, resolved from the subscription usage snapshot with a trailing-5h fallback). The report ranks sessions by in-window usage with per-provider totals and privacy/accuracy caveats, and embeds no transcript text or tool payloads.
- Added a troubleshooting guide with conservative recovery steps for common wrapper, private-runtime, subagent, install, update, and integration failures without touching normal `~/.pi/agent` configuration.

### Changed

- TLH now renders its initial startup header before slower resource collection, update-check, and usage-refresh work completes, then fills in those details asynchronously for a more responsive startup experience.
- TLH ticket workflows now scope `tk` to the current worktree by default (`<git-worktree-root>/.tickets`, or `<session-cwd>/.tickets` outside Git), keeping architect sessions, child sessions, `/tk-status`, and Bash-launched `tk` commands on the same repo-local ticket store. Interleaved ticket UI actions now restore that scope correctly instead of accidentally drifting to another store.
- The installer now provisions `extensions/subagent/config.json` with `toolDescriptionMode: "compact"` during install and update. This reduces token overhead in subagent tool descriptions while preserving any existing user override such as `"full"`.
- Non-latest-release installs now keep a visible track warning naming the active install track, instead of only surfacing that state transiently during startup.
- Refreshed bundled default-extension pins, including the managed subagent stack (`pi-subagents` 0.31.9 and `pi-intercom` 0.8.0) plus the bundled optional OpenAI/Auth/MCP/search defaults, so fresh installs and managed updates pick up newer upstream fixes and compatibility updates.
- Release telemetry now reports only the `on`/`off` state of registered TLH experimental flags; unknown or custom experimental values remain ignored and unsent.
- TLH's architect/developer ticket workflow guidance now explicitly protects pre-existing user-owned worktree and index changes from being overwritten or discarded during scoped implementation tasks.

### Fixed

- Restored Anthropic and OpenAI Codex subscription usage in the footer, which disappeared under Pi 0.81 when upstream removed the auth-storage API the usage service depended on.
- OpenAI weekly/daily usage now shows days, not just hours.
- Provider totals in `/what-consumed-my-session-limit-and-tokens` now stay provider-scoped instead of repeating model attribution in the totals row.
- Installer backup cleanup now only removes backups it created (exact TLH filename forms with an empty/`tlh-tickets`/`tlh-defaults`/`before-install` marker and a TLH timestamp), so a user-created file such as `settings.json.backup-my-personal-copy-<timestamp>` is no longer eligible for automatic deletion.

## [0.29.0] - 2026-07-12

### Added

- Support for `max` thinking.
- Support for `pi`'s cache missing alerts. Enabled by default.
- Reworked the report generated by `/tokens`:
  - It now splits subagents usage by type (developer, reviewer, etc.) and provider (Anthropic, OpenAI).
  - It attempts to show `cache misses` and explain what they are.
  - Usage by tools and MCPs is now more clear.
- (Beta) TLH should now report its status better when working within terminals like Herdr and Cmux. Before, it was showing as `idle` when the primary agent was idle but subagents were still running.
- Bumped `gnosis`' version: it now defaults to citing the person that added an entry.

## [0.28.0] - 2026-07-09

### Removed

- Removed the bundled `pi-triage-comments` extension. Existing TLH-managed `pi-triage-comments` installs are force-removed on the next `tlh` install or update; packages added manually to that isolated profile are preserved.

### Changed

- Bumped TLH's pinned upstream Pi runtime from 0.80.3 to 0.80.5 for the private runtime installed under `~/.the-last-harness/runtime`.
- Weekly subscription usage now appears by default only when less than 25% remains; explicit `/usage weekly on` or `/usage weekly off` preferences still override that auto-show behavior.
- The bundled `developer` subagent now uses `anthropic/claude-sonnet-5` with `thinking: medium` on the Anthropic path. The OpenAI-Codex model (`openai-codex/gpt-5.4`) is unchanged.
- Switched the bundled critical `pi-subagents` default from the reviewed TLH git tag to the published scoped npm package `npm:@diegopetrucci/pi-subagents@0.31.1`, while preserving migration from existing upstream and TLH git installs so the isolated profile lands on one canonical bundled source without duplicates.
- Bumped the bundled managed `pi-web-access` default extension pin from `npm:@diegopetrucci/pi-web-access@0.10.8` to `npm:@diegopetrucci/pi-web-access@0.10.10`, while keeping migration coverage for upstream and prior TLH git replacement sources intact.
- Bumped the bundled critical `pi-subagents` default extension pin from `npm:@diegopetrucci/pi-subagents@0.31.2` to `npm:@diegopetrucci/pi-subagents@0.31.3`.
- Bumped the bundled critical `pi-intercom` default extension pin from `npm:@diegopetrucci/pi-intercom@0.6.2` to `npm:@diegopetrucci/pi-intercom@0.7.0`.
- The generated `tlh` wrapper now exports `NODE_COMPILE_CACHE` pointing at a stable directory under the pinned private runtime (`<runtime-prefix>/node-compile-cache`) on the interactive `pi` launch path, so Node's on-disk compile cache persists across launches for a modestly faster warm startup. Helper subcommands (`update`/`defaults`/`tickets`) are unchanged, and the cache directory remains runtime-owned and is removed on uninstall.

### Fixed

- TLH autocomplete now hides `/scoped-models`, `/subagents-profiles`, `/subagents-check-profile`, `/subagents-models`, `/skill:pi-subagents`, `/skill:librarian`, `/skill:pi-intercom`, `/websearch`, `/curator`, and `/search` in slash-command-name completion.
- The librarian subagent now explicitly permits `git remote get-url` for required local-checkout remote identity verification before trusting a bounded local checkout or temporary clone during read-only repository research.
- Fixed managed RTK install validation to accept `rtk rewrite` exit code 3 in addition to 0, since rtk >= 0.35.0 intentionally exits 3 for a rewrite plus ask/default permission verdict while still printing the rewritten command. Previously TLH's installer rejected the authentic pinned rtk 0.42.4 binary with "downloaded RTK binary did not validate", breaking install/update at the RTK step.

## [0.27.0] - 2026-07-01

### Removed

- Removed the bundled `pi-librarian` extension. Existing TLH-managed `pi-librarian` installs are force-removed on the next `tlh` install or update; packages added manually to that isolated profile are preserved. The leftover `extensions/librarian.json` file in the isolated profile is also cleaned up during migration.
- Removed the old `/rtk` command UI; `/rtk enable`, `/rtk disable`, and `/rtk status` are no longer available.

### Changed

- Updated the bundled main-track `pi-subagents` default extension pin to reviewed upstream-main commit `a7e76d212dfa788c59538e44afddad326c074b86` so TLH main/ref users can test the issue #30 async-start chat result body suppression fix while keeping the live widget, without a TLH release.
- Promoted `contrarian` from an experimental opt-in to a bundled default minor subagent. README and command docs now describe it as a sparing adversarial stress-test path rather than a `/experimental` enable/disable toggle.
- The `librarian` subagent now performs read-only GitHub repository research directly via the `gh` CLI and `git` through `bash`, without a separately managed extension package. **Prerequisite:** `gh` must be installed and authenticated (`gh auth login` / `gh auth status`). Without it, librarian reports what it could not verify rather than silently failing.
- Migrated TLH away from the old bundled `pi-rtk` fork to a managed pinned native RTK integration. TLH now installs `rtk-ai/rtk` `v0.42.4` at `~/.the-last-harness/agent/bin/rtk`, hard-fails install/update if that managed binary cannot be installed and validated, and uses `RTK_DISABLED=1` or `tlh.rtk.disabled` instead of the old default-extension opt-out flow.
- Updated the bundled `mcporter` pin to `npm:@diegopetrucci/pi-mcp-adapter@2.10.1` instead of the previous fork git tag, reducing installer checkout work while preserving the existing MCP adapter behavior.
- Moved the bundled `pi-web-access` default from the previous Diego git tag to `npm:@diegopetrucci/pi-web-access@0.10.8` and now migrates prior/customized replacement sources to the scoped TLH npm package.

## [0.26.0] - 2026-06-25

### Changed

- Refreshed pinned TLH package dependencies and bundled extension references across package metadata, installer validation, and docs.
- Added a GitHub downloads badge to `README.md` for quicker release-install visibility.
- Added CI/status-check monitoring guidance for post-PR TLH workflows, plus an opt-in `ci-failure-investigation` experimental path for read-only investigation before asking whether to proceed.

## [0.25.0] - 2026-06-24

### Added

- TLH now bundles a first-party experimental `contrarian` subagent, kept default-off behind `/experimental enable contrarian`, with opt-in guidance across TLH experimental primary-agent prompts and README docs. When enabled, `contrarian` is intended mainly for sparing pre-ticket adversarial stress-tests of plans, assumptions, product directions, bug hypotheses, and review conclusions — not the routine `code-reviewer` diff pass and not a replacement for the broader `oracle` second opinion.

### Changed

- Replaced the bundled `pi-oracle` extension (`npm:@diegopetrucci/pi-oracle`) with a first-party oracle subagent that performs direct high-reasoning read-only analysis. The subagent uses the opposite-provider model pattern (mirroring `code-reviewer`) with high thinking, so it reasons independently from the primary session. No external extension is required.
- Updated the bundled `pi-subagents` pin and TLH provider-aware review defaults: when TLH injects an opposite-provider model for `code-reviewer` or `oracle`, it now also supplies a same/current-provider fallback plus a warning notice that review independence is reduced if the fallback is used.
- TLH now instructs agents never to create a git commit on their own; all commits require explicit user approval before proceeding.

## [0.24.0] - 2026-06-22

### Changed

- Removed the per-launch `pi --version` probe from the `tlh` wrapper. The version check ran on every invocation to validate the pinned runtime; it is now replaced with a lighter-weight check, making `tlh` start faster.

### Fixed

- Fixed uninstall safety for runtimes that were migrated from a legacy TLH install: a `migrated`-origin ownership marker now causes `tlh uninstall` to use a surgical `npm uninstall` rather than `rm -rf`, so any packages co-located in a shared prefix are preserved.
- Tightened private-runtime ownership gating: the installer and uninstaller now require an affirmative `.tlh-runtime-owned` marker (with schema-version, package name, and a realpath-matched path) before treating a runtime prefix as TLH-owned. An unmarked or path-mismatched prefix is refused at install time and skipped at uninstall time, with a manual-removal hint printed instead. Existing installs receive the marker automatically on the next `tlh update` or installer rerun.

## [0.23.0] - 2026-06-20

### Changed

- TLH now runs a self-contained pinned Pi runtime at `~/.the-last-harness/runtime`, exec'd by absolute path and isolated from any global `~/.local` Pi install. The installer and uninstaller never auto-remove `~/.local/bin/pi`; the uninstaller removes the private runtime when it is TLH-owned, and only touches a `~/.local` Pi under the explicit `--force-include-pi` flag.
- Bundled installer-managed runtime dependencies outside `package.json` are now explicitly pinned too: bundled npm default extensions in `config/default-extensions.json` use concrete versions, existing TLH git-fork defaults stay tag-pinned, and managed Gnosis now defaults to the pinned `v0.5.3` release instead of resolving `latest` unless you override it.
- TLH now suppresses the upstream Pi "Update Available — Run `pi update`" launch banner. Because TLH pins Pi to a supported version window, the upstream update prompt is misleading noise — `tlh update` is the correct update path. TLH's own update notifications are unaffected.

## [0.22.2] - 2026-06-19

### Changed

- Temporarily pinned TLH package metadata, peer-compatibility guidance, and install/update docs to upstream Pi 0.79.7 while the upstream 0.79.8 breakage is active.

## [0.22.1] - 2026-06-18

### Fixed

- Fixed the tracked package-lock release metadata inconsistency that shipped in 0.22.0.

## [0.22.0] - 2026-06-18

### Changed

- Switched the bundled `mcporter` default extension from `npm:pi-mcp-adapter` to a TLH fork pinned to `git:github.com/diegopetrucci/pi-mcp-adapter@tlh-v2.10.0-1`. The fork's only behavior change is the MCP status-bar footer: it now uses the dim style (matching the other footer lines) and lists actively-connected server names after the count when one or more servers are connected (e.g. `MCP: 1/1 servers, atlassian`).

## [0.21.0] - 2026-06-16

- Active non-locked primary agents now respect user `/model` choices and persist them per primary under `tlh.primaryAgent.modelOverrides.<primary>`; reset with `/switch-primary-agent model reset`. Locked primaries such as Rush keep fixed defaults.
- `code-reviewer` continues to prefer the opposite available provider for review independence, without forcing unavailable Codex-only defaults.
- Bundled the updated `pi-subagents` tag with the completion-guard fix for VCS/PR false positives.

## [0.20.0] - 2026-06-15

### Changed

- The TLH git commit footer is now coauthor-only: `Co-authored-by: The Last Harness <hi@thelastharness.com>`. The decorative `🤖 Generated with ...` heading line has been removed. GitHub and git log co-authorship attribution is unchanged. The attribution guard now requires a blank line before the coauthor trailer (or a footer-only message) to match git trailer parsing rules; commit messages with only a single newline before the trailer are rejected.
- TLH now requires upstream Pi >=0.79.1. Installer checks, wrapper defaults, package metadata, and current install/update docs all use the raised runtime floor.
- The compact (non-expanded) subagent view now hides the artifact-path line - press Ctrl+O for the expanded view that still shows it - and renders the current tool command (e.g. long `bash` invocations) in full, wrapped to terminal width and capped at 3 lines with `...` on overflow instead of mid-flag `...` truncation.
- `code-reviewer` now prefers an available opposite provider for review independence: Anthropic sessions try the OpenAI Codex subscription provider when it is available, OpenAI/OpenAI-Codex sessions try Anthropic Opus when it is available, and OpenAI API-only setups are not forced onto unavailable Codex-only defaults.

### Fixed

- The TLH startup header now mirrors upstream Pi 0.79.1 project-trust behavior. It keeps `AGENTS.md` and `CLAUDE.md` visible as context even when trust is unresolved, hides trust-gated project `.pi` and `.agents/skills` resources until the project is trusted, and honors the nearest saved trust decision inherited from parent folders in the isolated TLH profile.
- Bundled the updated `pi-subagents` tag with the observability fix for non-zero child exits and SIGTERM-like failures.
- Bundled `pi-subagents` now cleans up run-owned background processes when terminal child runs finish, while soft pause and resume remain non-destructive.

## [0.19.0] - 2026-06-09

### Fixed

- Fixed the `/annotate-git-diff` review window failing to load Monaco in environments where the WebView could not load packaged editor files from disk (e.g. WKWebView with a null origin). Monaco editor, syntax-highlighting tokenizers, and the worker source are all inlined into the review window's HTML at build time, so the window works from any WebView origin without runtime file-system fetches.
- Primary-agent thinking is now asserted on every primary switch. Previously, switching back to architect after a Rush session could leave thinking at Rush's low level instead of reapplying architect's default when Rush had left the session below architect's medium floor.

### Changed

- Rush, product, and bug-hunter now run at fixed thinking levels. Attempting to change thinking under these primaries with `/thinking` or `/effort` returns a clear error: `Thinking is locked at "<level>" for the <name> primary agent.` The locked levels are: rush → low (off on the OpenAI Codex subscription provider), product → high, bug-hunter → high.
- Architect now enforces a minimum thinking floor of medium. `/thinking` and `/effort` cannot set architect thinking below medium. Any session currently running architect below medium will be bumped to architect's default thinking on the next primary apply (session start or primary switch).

## [0.18.0] - 2026-06-08

### Added

- The Architect (the primary TLH subagent) can now use MCP tools via the `mcp` tool grant, enabling MCP-backed workflows from the architect role.

### Changed

- The TLH update-available notification has been reworded for clarity and is now install-track aware. The suggested command now matches the install track (`latest-release`, `pinned-tag`, `ref`, or `custom`); `custom`-track installs no longer receive a misleading plain `tlh update` suggestion.
- Documentation refresh: `README.md`, `docs/commands.md`, and `docs/install.md` updated so the documented `tlh` command and update references match current behavior.

## [0.17.0] - 2026-06-06

### Changed

- Bundled `pi-subagents` now pins `git:github.com/diegopetrucci/pi-subagents@tlh-v0.26.0-5`.
- The `tlh` wrapper now pins the absolute `pi` path at install/update time for faster launch; the minimum Pi version (>=0.76.0) is enforced at install/update time rather than on every `tlh` invocation. If the pinned binary is later moved away or removed, the wrapper falls back to PATH discovery automatically; if it is replaced in place with an unsupported version, run `tlh update` to re-validate and repin.
- The footer no longer shows the model provider name; the provider prefix is always hidden.
- Context cap is now a built-in TLH feature (no longer a bundled default extension). The bundled `@diegopetrucci/pi-context-cap` default extension has been removed and will be force-uninstalled from existing isolated profiles on the next `tlh` install or update. Previous `tlh.disabledDefaultExtensions: ["context-cap"]` opt-outs are intentionally **not** preserved - those entries are silently pruned on upgrade. To opt out of the cap again, run `/toggle-context-cap` or set `tlh.contextCap.disabled: true` in your isolated settings.
- TLH now records bundled default-extension provenance in `tlh.defaultExtensionProvenance.managedPackageIdentities` so retired-default cleanup can distinguish TLH-managed packages from later manual re-adds. Older installs migrate this metadata on update; legacy Plannotator is still cleaned up once during that migration.
- `tlh` install/update now force-removes the retired bundled `permission-gate` and `confirm-destructive` confirmation packages from existing isolated TLH profiles. New installs already omit both packages, and this cleanup only touches the isolated TLH profile (for example `~/.the-last-harness/agent/settings.json`), not normal Pi config under `~/.pi/agent`.
- Renamed the first-party git-diff review command/docs/UI copy to `/annotate-git-diff` and the packaged extension name to `annotate-git-diff`; historical attribution still references the upstream `pi-extension-diff-review` and `pi-diff-review` packages.

### Added

- Added `/toggle-context-cap` slash command: toggles the 200k effective context-window cap for auto-compaction.

### Removed

- Removed Plannotator from the bundled default-extension manifest and TLH command reference. TLH updates/settings merges now remove the old `npm:@plannotator/pi-extension` package only when it is still tracked as a retired TLH-managed default; if you still want Plannotator after updating, manually re-add it.

## [0.16.0] - 2026-06-03

### Added

- Added `docs/commands.md`: a command reference listing all slash commands available in a TLH session, grouped into upstream Pi built-ins, TLH commands, and visible bundled extension commands, with a separate section for autocomplete-hidden bundled commands.
- Added `/version` slash command that reports the installed TLH version and the upstream Pi runtime version in concise plain text.
- Added TLH commit attribution for agent-created git commits: the isolated TLH profile now defaults to a TLH-branded commit footer, `/toggle-tlh-git-attribution` persistently disables or re-enables it by managing boolean `tlh.attribution.commit` settings, and git push behavior is unchanged.

### Removed

- Removed the bundled `confirm-destructive` default extension. New installs no longer ship destructive-action confirmation prompts. Existing installs were initially unaffected by the 0.16.0 upgrade, but a later `tlh` install/update now force-removes that retired package from the isolated `~/.the-last-harness/agent/settings.json` `packages` array. Normal Pi config under `~/.pi/agent` is unchanged.

## [0.15.0] - 2026-06-01

### Added

- Added `/review` slash command: interactive mode picker plus `uncommitted`, `branch`, `commit`, `pr`, and `folder` modes; branch mode prompts for its base branch (defaulting to `main` but allowing stacked bases), PR mode integrates with the `gh` CLI and prompts before switching branches, and review runs in an isolated `code-reviewer` subagent while the architect presents a digested summary.

### Breaking

- Removed `--no-pi-install` from install and update flows. When `pi` is missing, TLH now always attempts the managed per-user install under `~/.local`, and install/update stop with an actionable error if that install cannot complete.

### Changed

- TLH now requires upstream Pi >=0.76.0. When `pi` is missing, the installer continues to add a compatible per-user Pi runtime under `~/.local`.
- Installer and update flows now hard-fail when an existing `pi` on `PATH` cannot be version-verified, with actionable upgrade guidance, instead of continuing past an unverifiable runtime.

## [0.14.0] - 2026-05-27

### Added

- Added `uninstall.sh` and the `curl -fsSL .../uninstall.sh | bash -s --` one-liner for removing the isolated TLH profile, `tlh` wrapper, and (conditionally) the global pi package. Flags cover dry-run, path overrides, pi-removal overrides (`--force-include-pi`, `--keep-pi`), quiet, and verbose.
- Added `piInstalledByTlh` field to `install-state.json`, written at install time so the uninstaller can decide whether to remove the global pi package without touching a shared or pre-existing install. The field is additive: older installs that lack it are unaffected and default to leaving pi in place.

### Changed

- The uninstaller no longer prompts for confirmation. It prints the removal plan and proceeds immediately. Use `--dry-run` to preview what would be removed without making any changes.

## [0.13.0] - 2026-05-26

### Added

- TLH now bundles the upstream `pi-mcp-adapter` as the non-critical default extension `mcporter`, making it easier to connect TLH to MCP servers out of the box. See `docs/mcp.md` for setup, OAuth, config locations, and opt-out guidance.

### Changed

- Managed git-checkout refreshes now keep dirty-checkout backup output concise by default while still preserving local changes; verbose diff details remain available in verbose mode.

## [0.12.0] - 2026-05-26

### Changed

- TLH installs and updates now place the bundled Pi runtime per-user under `~/.local` (so `pi` lands at `~/.local/bin/pi`) instead of using a global `npm install -g`. This removes the need for `sudo`, matches Pi's own install guidance, and is consistent with the default TLH bin dir (`~/.local/bin`). When the per-user prefix is not yet on `PATH`, the installer prepends it for the current process and prints a one-time hint to add `export PATH="$HOME/.local/bin:$PATH"` to your shell profile.
- The Pi version-too-old upgrade hint now points at the same per-user `npm install -g --ignore-scripts --prefix "$HOME/.local" @earendil-works/pi-coding-agent` invocation that the installer uses, so the suggested fix matches the install layout.

## [0.11.0] - 2026-05-26

### Added

- Added `/analyse-tlh-sessions` TLH session-analysis prompt.
- `/tlh-changelog` now shows TLH release notes from the packaged `CHANGELOG.md` while leaving manual upstream `/changelog` available.
- Bundled the patched TLH `pi-rtk` fork as a non-critical default extension, with quiet-tools-compatible load ordering and a documented `tlh defaults disable rtk` opt-out.
- Suppressed the upstream Pi Anthropic extra-usage startup warning by default (`warnings.anthropicExtraUsage: false`); re-enable it by setting `"warnings": { "anthropicExtraUsage": true }` in `~/.the-last-harness/agent/settings.json`.
- `pi-web-access` (Exa-only fork at `tlh-v0.10.7-1`) bundled as a non-critical default extension; supplies `web_search`, `fetch_content`, and `get_search_content` tools used by the `web-scout` subagent.
- `web-scout` minor subagent (read-only, isolated fresh context, Exa-backed) for general web research; delegated freely by the architect.
- Rush selectable primary-agent support for small bounded implementation tasks, with direct edits and narrow validation outside the default architect `tk`/developer/review loop.
- Provider-aware TLH model/thinking defaults: OpenAI/OpenAI-Codex sessions prefer GPT-5.5, and Rush switches thinking off there while Anthropic keeps Opus with low thinking.

### Changed

- TLH now hides upstream Pi automatic changelog/update notices in the isolated profile by default to reduce startup noise.
- Couple `tlh defaults disable/enable anthropic-auth` with `warnings.anthropicExtraUsage` so the upstream extra-usage warning reappears when the compatibility layer is off; installer reruns also stop re-introducing the suppression for users who have opted out.
- Bundled TLH `pi-rtk` default now points at the no-footer fork tag, preserving `/rtk` repo-tooling behavior without adding a persistent footer indicator.
- Bundled `pi-web-access` now defers to existing upstream/manual `pi-web-access` installs during normal merges and updates, avoiding duplicate `web_search`/`fetch_content`/`get_search_content` providers unless you explicitly switch to the TLH fork.
- Bundled critical `pi-subagents` now pins `git:github.com/diegopetrucci/pi-subagents@tlh-v0.26.0-1`, matching the merged fork tag and the reduced bundled slash-command surface (`/subagents-doctor` only).
- Footer restructured into three logical lines: working directory/git (unchanged), a single flowing `agent: ... • model • thinking • context` line, and an optional session-stats line showing cost and/or subscription usage. Empty lines are omitted entirely.
- Subscription usage session label now reads e.g. `5h session 27% used` (was `5h 27% used`).
- Removed the `/tlh`, `/harness`, `/agent`, and `/architect` TLH slash commands. Use `/switch-primary-agent` for explicit primary-agent status/default controls, or `Shift+Tab` to cycle the active primary.
- Non-stable-install track warning is now rendered in the TLH header instead of as a standalone launch notice, and the launch notice copy was simplified.
- Trimmed the README power-user bundled-extension command list to match the reduced default-extension surface (no `/context-cap`, `/quiet-tools`, `/fff-*`, `/oracle-model`, `/intercom`, `/plannotator-*` in the list).

## [0.10.0] - 2026-05-21

### Added

- Added TLH footer git and pull request segments, including cached branch/status/PR rendering on the footer first line.
- Added OAuth subscription usage footer support for supported OpenAI/Codex and Anthropic sessions; weekly usage remains hidden by default and is controlled with `/usage`.
- Added `npm run validate` as the aggregate local, CI, and release validation command.

### Changed

- Architect primary agent sessions can now write and edit files directly.
- Default-extension and installer utility logic now use shared helper modules while preserving existing isolated-profile behavior.
- CI, release, contributor, and local-development docs now point at the aggregate validation command.

### Fixed

- Fixed staged installer and release-smoke support manifests to include shared helper modules required by the installer and default-extension tools.

## [0.9.0] - 2026-05-20

### Breaking

- **Gnosis is now mandatory** on supported platforms (linux/darwin × x64/arm64). The installer hard-fails on unsupported platforms instead of falling back gracefully.
- Removed installer flags `--with-gnosis`, `--without-gnosis`, and `--no-gnosis`. Passing these flags is now an error.
- Removed `tlh gnosis` wrapper subcommand (`status`, `enable`, `disable`). Use `node scripts/tlh-gnosis.mjs validate` for local validation.
- Removed `/gnosis` slash command. Gnosis prompt integration is always active when `gn` is available.
- Settings key `tlh.gnosis` is ignored and scrubbed on the next settings merge.
- `tlh update` now hard-fails on unsupported platforms (linux/darwin × x64/arm64). Existing installs on other platforms must stop using `tlh update`.
- Installs and updates require a reachable `github.com` to fetch the `gn` release binary; network failures abort the operation rather than silently skipping Gnosis.
- Any existing `tlh.gnosis.enabled = false` setting is scrubbed on the next merge and a managed `gn` binary will be installed into the isolated profile, regardless of prior opt-outs.

> **Internal note:** `TLH_SKIP_GNOSIS_INSTALL=1` exists as a test/benchmark escape hatch only; it is not a supported user opt-out.

### Changed

- `tk` ticket integration is now mandatory: TLH documents the `tlh tickets ...` helper, rejects legacy ticket opt-outs, re-enables legacy disabled ticket settings, provisions the pinned `wedow/ticket` v0.3.2 managed `<agent>/bin/tk` with SHA-256 verification and sanitized helper-tool handling when needed, keeps `<agent>/bin` on `PATH` for sessions, fails install/update if no valid `tk` can be found or installed, and records managed install SHA-256 for future pinned-source reinstalls.

## [0.8.1] - 2026-05-19

### Added

- Added a full validation GitHub Actions workflow for installer smoke checks, tests, settings-merge dry-runs, and package dry-runs.
- Added contributor guidance for local development and release-prep validation.
- Added tested helpers for parsing Git porcelain-v2 status and formatting TLH footer git/PR segments.

### Changed

- The installer, package metadata, and release workflow now require Node.js >=22.19.0 to match upstream Pi 0.75+.
- Non-critical default-extension fallback updates now use the old Pi-compatible positional `pi update <source>` form when the settings-wide refresh fails.

## [0.8.0] - 2026-05-19

### Added

- Added the product primary agent for strategy, product docs, and implementation-ticket shaping without source implementation.
- Added multi-primary switching across architect, product, and disabled modes via `Shift+Tab` and `/agent`, while keeping `/architect` compatibility.
- Bundled `npm:@gotgenes/pi-anthropic-auth` as a default extension to improve Anthropic Claude Pro/Max OAuth compatibility while preserving normal API-key behavior.
- Added `scripts/benchmark-context-cap-embedding.mjs` to compare default-extension install performance and package-size tradeoffs when embedding bundled defaults.

### Changed

- Bundled intercom now collapses incoming intercom/subagent result cards by default while leaving expanded content unchanged.
- Installer default-extension updates now run one settings-wide refresh for non-critical defaults with per-source fallback retries, while critical subagents/intercom packages are still installed and validated separately.
- Split the bundled TLH extension into focused modules to keep primary-agent, header/footer, Gnosis, telemetry, and update-check behavior maintainable without changing user-facing commands.

### Fixed

- Fixed latest-release installer assets and no-argument pipe-to-bash installs so they default to the latest-release update track without requiring `TLH_UPDATE_TRACK`, and avoid stage-0 Bash argument-forwarding failures.

## [0.7.0] - 2026-05-17

### Added

- Added the TLH architect workflow with bundled specialist subagents and safer setup/update handling for the isolated profile.

### Changed

- TLH-owned default settings now collapse upstream Pi changelog notices to the supported condensed one-line notice by default.

## [0.6.0] - 2026-05-13

### Added

- Added one pseudonymous TelemetryDeck launch event for interactive `tlh` session startup, with persistent settings/env opt-outs.
- Bundled `npm:@diegopetrucci/pi-dirty-repo-guard` as a default extension.
- Bundled `npm:@ff-labs/pi-fff` as a default extension.
- Added `/gnosis` to toggle Gnosis prompt integration from an interactive `tlh` session, with `/gnosis status|enable|disable|toggle` for explicit actions.

### Changed

- Gnosis is now installed and enabled by default on supported platforms for profiles without an existing preference; `--without-gnosis`, `tlh gnosis disable`, and `/gnosis` disable remain persistent opt-outs across `tlh update`.

## [0.5.0] - 2026-05-12

### Added

- `tlh update` now reruns the installer update flow while preserving latest-release, pinned-tag, or ref/main update tracks.
- TLH now checks GitHub Releases in the background at startup and warns once when a newer release is available.
- Bundled `npm:@diegopetrucci/pi-openai-fast` as a default extension.
- Bundled `npm:@plannotator/pi-extension` as a default extension.

### Changed

- Expanded install and local-development guidance now lives in focused docs linked from the README.

## [0.4.0] - 2026-05-11

### Added

- Bundled `npm:@diegopetrucci/pi-context-inspector` as a default extension.
- Bundled `npm:@diegopetrucci/pi-librarian` as a default extension.
- Added a `DUMB ZONE` footer warning after context usage when context exceeds 200k tokens.

### Changed

- The TLH footer no longer shows token counters, subscription cost estimates, or the auto-compaction indicator.
- The default editor horizontal padding is now set to 1.
- README bundled-extension entries now link to their upstream package source.
- The startup header now shows context files on a single `Context:` line.
- The startup header now omits the keybinding hint line.
- The startup header now omits the upstream Pi version and shows the TLH version plus releases link only on the first launch after a TLH version change.

## [0.3.0] - 2026-05-11

### Added

- The TLH footer now shows steering and follow-up queue key hints while the user is typing during active agent work.
- README now includes a concise features overview.
- Added `scripts/release-notes.mjs` for tag-specific release notes sourced from `CHANGELOG.md`.

### Changed

- GitHub Releases now use the matching `CHANGELOG.md` section as release notes instead of generated commit summaries.
- Refined README install and update guidance.
- Release documentation now covers changelog-backed GitHub Release notes.

## [0.2.0] - 2026-05-10

### Added

- Optional Gnosis (`gn`) integration with install-time opt-in, `tlh gnosis` management commands, isolated managed binary support, and conditional system-prompt guidance.
- Added `tlh gnosis status`, `tlh gnosis enable`, and `tlh gnosis disable` helper commands for the isolated profile.
- Added Gnosis installer flags (`--with-gnosis`, `--without-gnosis`, and `--no-gnosis`) and managed-binary `PATH` handling in the wrapper.
- Added a custom TLH footer showing working directory, git branch, session name, token/cost/context stats, model/thinking state, and extension statuses.

### Changed

- The footer suppresses zero-cost estimates for subscription-backed usage.
- README and release checks now document and validate the Gnosis helper script.

## [0.1.1] - 2026-05-09

### Changed

- Replaced the bundled `pi-compact-bash` default extension with `pi-quiet-tools`.
- Default-extension opt-outs now recognize `compact-bash` as an alias for `quiet-tools`.
- Settings merges remove replaced default-extension package sources when upgrading.

## [0.1.0] - 2026-05-09

### Added

- Isolated `tlh` installer and wrapper around upstream Pi.
- Conservative isolated settings merge for `~/.the-last-harness/agent`.
- Bundled Pi extension, skill, prompt, and theme resources.
- Bundled default-extension opt-out management via `tlh defaults`.
- Bundled default external extensions for permissions, Oracle review, notifications, context caps, quieter bash output, and destructive-action confirmations.
- Custom TLH startup header, default prompt guidance, `/tlh` and `/harness` status commands, and `/effort` reasoning-effort picker.
- Tag-based GitHub Releases with generated pinned installer assets.
