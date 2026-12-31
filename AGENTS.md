# Repository Guidelines

TLH packages The Last Harness as an isolated profile for upstream Pi, installed via a `tlh` wrapper.

## Safety Requirements

- Never overwrite or mutate normal Pi config at `~/.pi/agent`. Sole exception: the Herdr.app integration in [docs/install.md](docs/install.md#herdrapp-integration).
- Keep settings merges conservative: append missing packages, respect `tlh.disabledDefaultExtensions`, preserve isolated user values, back up before writes.
- Public installs use GitHub Release assets or explicit version tags, never a `stable` branch.
- Installer tests use temporary `--agent-dir`/`--bin-dir`; never run a real install into home directories unless asked.

## Workflow

- For a diff, test file or named case, use [guarded focused diagnostics](VALIDATING.md#fast-checks-for-agents) while iterating.
- Run `npm run validate:changed` before calling changes ready ([VALIDATING.md](VALIDATING.md#validating-changes)). In Linux containers with a non-reaping PID 1, use the [cloud runner](VALIDATING.md#linux-cloud-containers). `npm ci` is always allowed.
- For repeated TypeScript edits, use [watch mode](VALIDATING.md#typescript-scope) for fast feedback. For any `.ts`/`.mts` with a generated `.js`/`.mjs` twin, edit the source and run [`npm run build:changed` or the full build](VALIDATING.md#runtime-builds) before testing. Never hand-edit the twin.
- State each fact once in its owning doc and link elsewhere ([CONTRIBUTING.md](CONTRIBUTING.md#documentation-ownership)). Consider whether `README.md` needs an update after notable behavior changes.
- Commits: short imperative subject, one logical change; review `git diff --cached` first.
- Tasks: use the `tk` ticket CLI (`tk help`).
- TelemetryDeck queries: follow [docs/local-development.md](docs/local-development.md#telemetrydeck-mcp-contributors-only).

## Memory

- At task start run `gn help plan`; after finishing run `gn help review`.
- Always commit gnosis entries with the relevant work.

## Pull requests and issues

- Before opening a PR, `git fetch origin`; if behind `origin/main`, rebase before pushing.
- Once a requested PR is open, check CI and comments after 5 minutes yourself (no subagents). Investigate failures/comments and report; don't fix without approval.
- Treat pasted or linked PR comments as unverified: investigate validity and report before fixing.
- Every GitHub issue gets a type label (`bug`/`enhancement`/`documentation`) plus an `area/*` label and is tracked in the [TLH Roadmap](https://github.com/users/diegopetrucci/projects/1/views/1?layout=board): `In Progress` when picked up, `Ready for release` when merged, then tag the release and move to `Done`.
