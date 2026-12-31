# Validating TLH changes

Use this document as the repository reference for final validation.

## Validating changes

Before considering changes ready, run:

```sh
npm run validate:changed
```

It lists the files changed since the merge-base with `origin/main`, plus staged, unstaged and untracked files (both sides of a rename count), then prints which plan it picked and why:

- **Reduced:** every path is docs-only (under `docs/`, `release-notes/` or `.gnosis/`, or a root-level `*.md` file; `agents/`, `prompts/` and `skills/` Markdown is product code) or under `tests/`. It runs the manifest checks except `check-installer-smoke`, `typecheck-runtime`, `check-runtime` and `lint-sh`, then, under the `TMPDIR` leak guard and without the subagent suites, the changed `tests/**/*.test.mjs` files, the tests that import a changed `tests/` helper (transitively) and the tests that name a changed doc. With no relevant test, it skips the test step.
- **Full:** anything else runs `npm run validate`'s sequence. So do a changed `*.sh` file (`lint:sh` covers them all), git errors, a missing merge-base, no changes, a deleted `tests/` file, a changed helper that no file imports (several are spawned as child processes) and a helper whose users cannot be traced to a test.

Test selection reads source text under `tests/`: a relative import, or a mention of the file name. It misses names built at runtime and tests that scan a directory instead of naming the file; CI runs the full suite on every PR.

## Linux cloud containers

When PID 1 leaves orphaned processes as zombies (for example, a container started with `tail`), process-cleanup tests can time out even after the children exit. Put [Tini](https://github.com/krallin/tini) on `PATH` and prefix the usual command with the cloud runner. In the TLH cloud image, add the directory containing the provisioned `tini` binary under `/workspace/.tlh-cloud/` to `PATH` for the session.

```sh
scripts/cloud-run.sh npm run validate:changed
```

The runner checks that Node reports a named pass and an intentional failure with the expected exit status, then executes the requested command under Tini in subreaper mode. Test selection, concurrency, leak checks and exit status still belong to the original command. If the check reports `EPERM` or incomplete results, check child-process permissions and inherited Node filters before trusting test output. Tini cannot grant permissions.

For a read-only home, set `XDG_CACHE_HOME` to a writable private directory outside the checkout when running `gn`. Check that `git merge-base HEAD origin/main` works if you expect reduced validation.

## Standard full validation

```sh
npm run validate
```

Release preparation and final-validation tickets use this full command.

**Dependency precondition:** `npm run validate` runs against whatever is in `node_modules`; `check:package-versions` reports missing or stale direct packages with `npm ci` as the remediation (always allowed here, per [AGENTS.md](AGENTS.md)). CI and `.symphony/setup` install from the lockfile.

`npm run validate` is sequential and fail-fast. `scripts/validation-checks.mjs` and `scripts/run-validation.mjs` are the authoritative ordered inventory; `.oxlintrc.json`, `package.json` (`lint`, `format:check`), and `.github/workflows/ci.yml` own the lint, format, and CI definitions. Local gitleaks scans use `.gitleaks.toml` and stay outside `npm run validate` and CI.

## Fast checks for agents

`npm run validate` takes about 5-9 minutes locally (observed December 2026), and `validate:changed` can fall back to it, so set tool timeouts to at least 600 seconds.

For diagnostics in [Linux cloud containers](#linux-cloud-containers), prefix the commands below with `scripts/cloud-run.sh`.

### Check formatting and metadata early

Run `npm run validate:preflight` for two concurrent groups of checks. The lint group runs lint, formatting and ShellCheck in order. The package group covers metadata, lazy imports, settings and documentation. A failure stops that group and the other finishes. This diagnostic omits compilation, installer smoke and tests. Finish with [final validation](#validating-changes).

### Choose tests from the diff

```sh
npm run test:changed -- --print
npm run test:changed
```

Preview first. `--print` shows a chain from a changed file to each selected test or the reason for delegating to validation. It runs no checks. Without `--print`, the command runs the plan using the focused runner below or the full `npm run validate` sequence. Runtime edits run `npm run check:runtime` before focused tests so stale generated code fails early.

The planner uses the [same Git diff](#validating-changes) as final validation. It follows literal paths and filenames through imports, Jiti, spawned scripts, helpers and generated twins. It adds known directory scans for root tests, packaged extensions, primary sources and wrapper scripts. An empty diff, Git errors, deletes, shared loaders, config, product Markdown, unsupported paths or a file with no traceable test trigger full validation. Docs-only changes delegate to `npm run validate:changed`. Mixed diffs include root tests from its docs selector.

This is a diagnostic estimate. Computed paths and new discovery mechanisms can hide consumers, and a shared filename can select extra tests. Always run [final validation](#validating-changes) before handoff.

### Choose exact files

Pass exact test paths from the repository root to `npm run test:focus`.

```sh
npm run test:focus -- tests/cloud-run.test.mjs tests/decoy-home.test.mjs
npm run test:focus -- extensions/subagents/test/unit/child-protocol.test.ts --test-name-pattern='accepts consumed event shapes'
npm run test:focus -- --watch tests/decoy-home.test.mjs
```

You can mix `tests/**/*.test.mjs` files with `.test.ts` files directly under `extensions/subagents/test/{unit,integration,e2e}/`. The runner starts only the selected files, with the usual temp-directory leak guard, isolated profiles and subagent TypeScript loader. Unknown paths, zero matching tests across the selection, failures, skips, cancellations and todos fail the diagnostic.

`--watch` reruns the selection after JavaScript, TypeScript or JSON edits under `tests/`, `extensions/` or `scripts/`. Saves during a run queue a fresh run after cleanup. Stop with Ctrl+C. For tests that read generated code, [build the mirrors](#runtime-builds) first.

## Temp-dir leak attribution

The leak guards (`npm test`, CI shard runner) set `TLH_TEMP_DIR_OWNER_LOG` so leak reports name the creating test file, and list the relative paths inside each leaked directory to identify the late writer (for example `sessions/async-*/...` points at a detached runner or mock-Pi child). Mechanics: `scripts/run-test-tmpdir-guard.mjs` and the subagent test helper `createTempDir()`.

## Test-runner concurrency policy

`TLH_TEST_CONCURRENCY` (a positive integer) overrides test concurrency in the root guard, imported subagent runner, and CI shard entrypoint; defaults and invalid-value handling live in those scripts.

The local dot, subagent and focused runners report failures to stderr as tests finish. Each message includes elapsed time since the Node test process started, the file, the case and a focused rerun command for standard test paths. The current suite continues. The original reporter, exit status, TAP checks and cleanup guards still determine the result.

## Opt-in CI shard timing reports

Each test job in the CI workflow publishes its shard wall time and up to five slowest files in the GitHub Actions summary. File durations overlap when tests run concurrently.

For a contributor-only timing report, set `TLH_CI_TIMINGS_DIR` to an absolute directory outside `HOME`, `TMPDIR`, `TMP`, and `TEMP`, then run the shard runner; unset, nothing is collected:

```sh
TIMING_DIR="/var/tmp/tlh-ci-timings-$$"
mkdir -p "$TIMING_DIR"
TLH_CI_TIMINGS_DIR="$TIMING_DIR" node scripts/run-ci-test-shard.mjs 1/2
```

Use a distinct directory (or keep the report names) for shard `2/2`. `scripts/run-ci-test-shard.mjs` owns the report format. Failed or cancelled runs are not benchmark samples. Timing samples are an investigation aid, not a stable p90 claim; remove old reports when done.

## Manual macOS shard benchmark

`.github/workflows/macos-ci-benchmark.yml` is a manual-only workflow that owns its layouts, inputs, and artifacts; to disable it, stop dispatching it or revert only that file. Use a controlled same-commit protocol for comparisons:

1. Fix the commit, Node version, runner image, and test inputs; do not overlap dispatches.
2. Alternate `baseline` and `experimental` runs with at least three successful samples each, labeling every sample warm or cold cache and never mixing them in one summary.
3. Only then repeat at least three samples for an explicit positive concurrency value against the matching layout.
4. Compare test execution separately from setup and runner start delays. Do not claim a stable p90 from these sample sets.

Artifacts for failed, cancelled, or incomplete reports are labeled `INCOMPLETE-BENCHMARK.txt` and must never be presented as speedups.

## Routine local validation and failure handling

- Run one normal `npm run validate` pass for routine local final validation; do not repeat it or turn CI-shard commands into local stress loops.
- `node scripts/run-ci-test-shard.mjs <N>/2` is for CI-shaped diagnostics only. Its lanes reuse `<base HOME>/lane-*` directories and contend for CPU, so do not loop over shards.
- If a final-validation command fails, `test-runner` reports the failure and stops. An architect may separately authorize one named-test diagnostic rerun when more evidence is needed; without that authorization, do not rerun suites or shards.

## Test suites and output modes

Use the default aggregate command for normal local checks:

```sh
npm test
```

The imported suites can be targeted individually:

```sh
npm run test:subagents:unit
npm run test:subagents:integration
npm run test:subagents:e2e
```

CI jobs, runners, shards, and timeouts are defined in `.github/workflows/ci.yml`; the imported-suite runner enforces the zero-failure/skip/todo counts.

### Focused diagnostic runs

When you know the file, use [the guarded file command](#fast-checks-for-agents). To search an entire subagent suite by test name, use the direct runner.

```sh
node scripts/run-subagents-tests.mjs integration --test-name-pattern='processes all items'
node scripts/run-subagents-tests.mjs integration --test-name-pattern 'processes all items'
```

The direct runner accepts those forms only for this diagnostic mode and rejects other reduced-selection options (`--test-only`, `--test-skip-pattern`, rerun-failures, tag filters, including via `NODE_OPTIONS`). It uses `spawnSync` without signal handlers, so a SIGTERM sent only to the direct runner PID can leave the test child and its `tlh-subagents-tests-*` root behind.

For expanded output from the root Node tests, use:

```sh
npm run test:verbose
```

Subagent successes remain concise in that aggregate command. Subagent failures automatically include their full TAP output.

Both `npm test` and `npm run test:verbose` run through `scripts/run-test-tmpdir-guard.mjs`, which isolates `TMPDIR`, reports leftover temp entries (a leak fails the run even when tests pass), and tears down the owned process group on cancellation; the CI shard runner (`scripts/run-ci-test-shard.mjs`) applies the same guard. Both give every root test file its own home (`tests/support/decoy-home.mjs`), and list a file that uses the default Pi profile there as a leftover named `<file>-used-the-default-pi-profile`. The guards detect leftover entries only; they do not certify process or handle cleanliness. An uncatchable SIGKILL (including an agent timeout group-kill) bypasses cleanup and can leave suite groups and the temp root behind.

A root test that leaves a process running on purpose starts it with `createSandbox()` from `tests/support/sandbox.mjs`, which stops the process and proves that it is gone before it removes any folder. That process must also end by itself, because no cleanup runs after a SIGKILL, and it must not write without a limit.

## TypeScript scope

For repeated edits, run `npm run typecheck:watch` from the worktree root. The first pass checks the root project. Subsequent saves reuse the running compiler. Watch mode writes no generated files.

Runtime projects have their own compiler options and include different files. For runtime edits, also run the matching command in a second terminal.

| Editing | Command |
| --- | --- |
| `scripts/**/*.mts` | `npm run typecheck:watch -- --project tsconfig.runtime-scripts.json` |
| `extensions/subagents/src/**/*.ts` | `npm run typecheck:watch -- --project tsconfig.runtime-subagents.json` |
| `extensions/**/*.ts` outside `extensions/subagents/` | `npm run typecheck:watch -- --project tsconfig.runtime-extensions.json` |

Earlier results stay visible. Wait for the check triggered by your latest save to finish in each affected project. Stop with Ctrl+C and restart after switching branches or changing dependencies, the lockfile, toolchain or project configuration. Always run [final validation](#validating-changes) with a fresh compiler before handoff.

### Runtime builds

Edit the TypeScript source of each [generated mirror](docs/local-development.md#develop-the-first-party-subagent-runtime). Before running tests that load generated JavaScript, refresh the mirrors and inspect both sides of the diff.

```sh
npm run build:changed
```

This development command uses the [same Git diff](#validating-changes) as validation. It builds the projects owning changed runtime sources or mirrors and asks TypeScript which other projects import the changed files, including transitive and type-only imports. Each selected project gets its usual full compiler check. The command prints its selection and keeps the timestamps of byte-identical outputs.

Missing outputs, registry drift, deletions, unrecognized inputs (including configuration changes), an unavailable diff or no changed runtime files trigger a full build. Leave `TLH_RUNTIME_TYPESCRIPT_TARGETS` unset. After switching branches or changing installed dependencies or toolchains, use `npm run build` to rebuild all three projects.

`npm run typecheck:runtime` checks all runtime projects. `npm run check:runtime` verifies generated outputs, registry and lint/format exclusions without writing files. Its `--noCheck` compiler pass still catches syntax errors. Both commands remain part of [final validation](#validating-changes).

`npm run check:lazy-import-boundaries` (in `npm run validate`) exists because Pi's extension loader injects the `@earendil-works/pi-coding-agent` alias only inside the jiti-loaded graph, so a dynamic `import()` into native ESM fails with `ERR_MODULE_NOT_FOUND`. Before adding a `SHARED_MODULE_ALLOWLIST` entry, verify the module is stateless: modules with mutable singleton state must not be shared across the two graphs.

## Useful targeted checks

When narrowing down installer or script changes, these targeted checks are useful:

```sh
bash -n install.sh
node --check scripts/tlh-gnosis.mjs
bash install.sh --dry-run --agent-dir "$(mktemp -d)/agent" --bin-dir "$(mktemp -d)"
bash -s -- --dry-run --agent-dir "$(mktemp -d)/agent" --bin-dir "$(mktemp -d)" < install.sh
```

Focused `npm run lint`, `npm run format:check`, and `npm run lint:sh` are described by their `package.json` scripts. For installer tests, prefer temporary `--agent-dir` and `--bin-dir` values.

## Installer performance baseline

The opt-in installer benchmark and its recorded baseline are documented in
[docs/installer-performance.md](docs/installer-performance.md). Use the package
script as the preferred invocation, passing checker options after `--`:

```sh
npm run check:installer-performance -- --mode remote --ref <tag> --upgrade-from <older-tag> --runs 3 --scenarios all
npm run check:installer-performance -- --mode checkout --ref <tag> --runs 1 --scenarios cold
```

It performs real network/package-manager work only in benchmark-owned temporary
paths and is not part of `npm run validate` or ordinary CI.

## Release-tier manual validation

Run `npm run check:startup-performance` during release preparation, not routine validation, from an empty temporary directory in the primary session as described in [docs/releasing.md](docs/releasing.md#prepare-a-release). It launches TLH in a PTY and measures timing, so results are sensitive to machine load. Profile-source selection and sanitizing are owned by `scripts/check-startup-performance.mjs` (`--help`).

The remaining first-party subagent live-session smoke is separate from `npm run validate`: against the packaged release candidate, verify the compact parent-facing tool description, native `contact_supervisor` coordination, a supported `:max` thinking badge, and delegation to the supported TLH minor agents with non-allowlisted blocking, user-scope/fresh-context enforcement, and an async `status`/`resume` cycle. This scope is part of the release-candidate checks for the Pi version pinned in `config/pi-runtime/package.json`. Record the candidate, profile, session evidence, and outcomes in the release validation notes/current release tracking.

Release objective: keep the steady-state first TLH header mean below `1000ms` (the checker's local default). `.github/workflows/startup-performance.yml` is an informational check with a looser budget set in that workflow.

If the checker fails, investigate before release instead of treating it like a normal unit-test failure. The output is a release signal to understand and address, not a standard deterministic test gate.

The following carried-forward checks are required release-preparation work for the pinned Pi version, remain separate from `npm run validate`, and must be recorded against the packaged release candidate:

- **MCP adapter coexistence:** at startup verify that the persisted `-builtin:mcp` exclusion prevents Pi's built-in-extension replacement warning and that `/mcp` is functional via the TLH adapter. This is temporary compatibility behavior; if TLH migrates away from `mcporter`, verify that it removes only a TLH-owned exclusion marked by `tlh.builtinMcpExclusionManaged: true`, clears the marker, and preserves unmarked user exclusions before validating native MCP.
- **Default theme on fresh install:** verify that Pi's `system` theme (the Pi default since 0.99.0) renders correctly on a fresh isolated-profile install and that the terminal color scheme is respected; theme default behavior is tracked in tlha-epyp.
- **Interactive fullscreen TUI:** verify that TLH sessions start in Pi's fullscreen mode by default (Pi 1.0.0+); confirm the transcript scrolls within the window, the editor stays fixed, and subagent tool-call and status widgets render correctly; then set `tuiMode: "regular"` and verify the session falls back to normal terminal scrollback.
- **Adapter MCP connectivity:** with at least one configured MCP server, verify the adapter connects, the footer shows the server count, and the proxy `mcp` tool is accessible.
- **Session persistence after first user message:** send a first user message and interrupt before the assistant replies; verify the session file exists and resume works correctly.
- **Model and thinking:** with a real provider, verify model-selection persistence and provider-backed thinking levels, including the supported maximum-thinking badge.
- **Native cache behavior:** with a real provider, verify native streaming and idle cache warming, cache-miss notices, and `cache_warm` usage/accounting.
- **Saved-session lifecycle:** after a saved assistant response, verify resume, branch/fork, and meaningful compaction.
- **Provider-backed subagent flow:** verify a live parent/child subagent turn through the installed release candidate.
- **Published-ref update convergence:** once the release ref advertises the Pi version pinned in `config/pi-runtime/package.json`, verify update convergence from that published ref.

### Pi 1.12.0 comparison status (reviewed 2026-12-25)

The 1.11.0→1.12.0 package comparison is recorded in [the upstream-sync inventory](docs/upstream-sync-inventory.md#pi-1120-review-evidence), together with the offline isolated packaged-install smoke. No provider, credential, or live-session checks were run. The checks below are all carried from the 1.11.0 comparison (reviewed 2026-12-21) and remain pending:

- **`@` file completion:** in a real terminal editor, type `@`, pick a file and then a directory, and confirm the prompt gets the plain path without the `@` and completion continues inside the directory; check that a selected file whose name starts with `!` or a single-segment absolute path (such as `/export`) does not run as a command when it starts the prompt. This exercises the TLH autocomplete wrapper over Pi's new `trigger` handling.
- **Session name in the footer:** after `name_session` (or `/name`) in a session with many entries, confirm the first footer line shows the new name and a later rename replaces it.
- **Session replacement:** after `/new`, `/resume`, `/fork` or `/clone` (1.11.0 disposes the retired session's model runtime), confirm the TLH subscription-usage footer segment and provider-auth preflight still work in the new session.
- **Claude Pro/Max OAuth with the `<model>` section:** run a multi-turn, tool-using session with `PI_ANTHROPIC_AUTH_DEBUG` set; record that the billing header is present on continuations and that the `<model>` section names the active model.
- **Cross-provider model switch:** in the same session, switch providers (for example Anthropic to OpenAI Codex and back), including a primary-agent switch that changes the model in `before_agent_start`, and confirm the `<model>` section names the model serving the turn.
- **Exit hint text:** quit an interactive session and confirm the printed hint matches the manual-recovery forms for both a default-storage and an outside-the-session-dir session ([Program resume](docs/integrations.md#program-resume-osc-7577)).
- **Externally located session:** resume it with `tlh --session '<path>'`, then check where `/fork` and `/clone` place the new session files.
- **Session-limit report scope:** run the report in an externally located session as a confirmation in a real session; tests already cover files outside the default root.
- **PTY terminal loss:** with `TLH_PROGRAM_RESUME=1`, close the PTY and check both upstream paths. A graceful SIGHUP shutdown exits 0 and intentionally keeps the last valid resume command; a dead terminal I/O stream (`EIO`-style) exits 129 after the bounded timeout. In both cases confirm no stray process remains and no new or unexpected resume frame appears beyond the last valid one.
- **Carried from 1.7.0:** the Claude Pro/Max OAuth session, real resume and `/tree` restoration, and Gemini streaming and tool calls checks.

## Final validation guidance

Final-validation ticket rules (exact ordered steps, `test-runner` dispatch) are in [docs/releasing.md](docs/releasing.md#release-notes-and-validation). After pushing changes that rely on CI, monitor the checks until they are green and investigate failures before considering the work complete.
