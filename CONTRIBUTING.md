# Contributing to The Last Harness

Thanks for helping improve The Last Harness (`tlh`). Keep changes small, safe, and easy to review. For command examples and deeper local workflows, see [local development](docs/local-development.md). For releases, see [releasing](docs/releasing.md).

## Project invariants

`tlh` is an isolated profile for the upstream Pi runtime and must never mutate a user's normal Pi configuration. The safety invariants are in [AGENTS.md](AGENTS.md#safety-requirements).

## Development setup

Use the Node.js version in `engines.node` of `package.json`, from the repository root, and run `npm ci`. Use temporary directories for installer and wrapper checks.

## Validation

Run `npm run validate` (what it covers, and diagnostics, are in [VALIDATING.md](VALIDATING.md); installer dry-run examples are in [local development](docs/local-development.md#test-installer-bootstrap-and-wrapper-behavior)).

For vendored/adapted upstream code and Pi-sensitive compatibility shims, see [docs/upstream-sync-inventory.md](docs/upstream-sync-inventory.md) before editing those areas.

Docs-only changes may use narrower validation, but review the diff before opening a PR. `npm run format` fixes formatting; `format:check` enforces it in validation.

## Packaged vs contributor-only files

The `files` allowlist in `package.json` defines what ships in the npm package; `npm run check:package-contents` enforces it. Contributor-only docs and tooling are excluded.

## Repo-only eval workflows

Contributor tooling only, not part of the packaged install: see [docs/workflow-evals.md](docs/workflow-evals.md).

## Documentation ownership

State each fact once, in its owner. Everywhere else keep at most one sentence plus a relative link to the owner's heading, and never restate values that live in code or config (versions, defaults, rosters, timeout ceilings, context caps) in prose: name the source file instead. Historical records (`CHANGELOG.md`, `release-notes/`, dated investigation docs) keep their original values.

| Topic | Owner |
| --- | --- |
| Safety invariants | [AGENTS.md](AGENTS.md#safety-requirements) |
| Install, update, uninstall | [docs/install.md](docs/install.md) |
| Installer flags | `install.sh --help`, `uninstall.sh` usage (doc-parity covers uninstall flags) |
| Troubleshooting and recovery | [docs/troubleshooting.md](docs/troubleshooting.md) |
| Slash commands and CLI subcommands | [docs/commands.md](docs/commands.md) |
| Subagent dispatch, supervision, skills | [docs/subagents.md](docs/subagents.md) |
| Timeout ceiling behavior | [docs/subagents.md](docs/subagents.md#timeout-ownership-and-execution-ceilings) |
| Timeout ceiling values | `extensions/subagents/src/agents/execution-ceiling.ts` |
| Project custom subagents | [docs/custom-subagents.md](docs/custom-subagents.md) |
| Model/effort behavior and project defaults | [docs/models.md](docs/models.md) |
| Per-role model/effort defaults, role roster | `agents/**/*.md` frontmatter |
| Node and dependency versions, Pi pin | `package.json`, `config/pi-runtime/package.json` ([why](docs/local-development.md#direct-dependency-pin-decisions)) |
| Bundled default extensions | `config/default-extensions.json` |
| MCP, web search, telemetry, git attribution | [docs/mcp.md](docs/mcp.md), [docs/web-search.md](docs/web-search.md), [docs/telemetry.md](docs/telemetry.md), [docs/git-attribution.md](docs/git-attribution.md) |
| Gnosis, `tk`, terminal bridge | [docs/integrations.md](docs/integrations.md) |
| Validation | [VALIDATING.md](VALIDATING.md) |
| Local development and testing | [docs/local-development.md](docs/local-development.md) |
| Workflow evals | [docs/workflow-evals.md](docs/workflow-evals.md) |
| Releases | [docs/releasing.md](docs/releasing.md) |

## Style and change expectations

- Follow the existing structure and naming in the repository.
- Keep installer output clear and actionable.
- Prefer explicit paths over implicit environment defaults when writing settings.
- Update `README.md` or docs when a user-visible behavior change warrants it.
- Do not add `CHANGELOG.md` entries in PRs; `npm run check:changelog-release-only` enforces it. Rules: [docs/releasing.md](docs/releasing.md#changelog-entry-rules).
- Avoid broad refactors or unrelated cleanup in focused changes.

### Retiring installer migrations

Migrations fall into two tiers with different removal rules:

1. **Inert migrations** (opt-out prunes, settings-key scrubs, cleanup of unread profile files) may be removed once they are at least 3 minor releases old (e.g. a migration introduced in v0.40 becomes removable in v0.43).
2. **Protective migrations** (force-removal of packages that conflict with first-party features, PATH-visible artifact cleanup, physical cleanup of retired subagent packages) require an aggregate `Tlh.App.version` telemetry check before removal to confirm adoption is negligible — see [docs/local-development.md#telemetrydeck-mcp-contributors-only](docs/local-development.md#telemetrydeck-mcp-contributors-only).

The provenance-gated and force-removal mechanisms themselves stay in place while any active source still uses them.

## Pull requests and CI

Before requesting review, work through the checklist in the [pull request template](.github/PULL_REQUEST_TEMPLATE.md); it covers the safety invariants, tests, docs, and secret/path hygiene.

Every PR description should end with the `Install this branch` command from the template, using the branch name in both the raw URL and `--ref` value.

**Pin PRs** — PRs that update a still-external component's `config/default-extensions.json` fork tag (e.g. `tlh-vX.Y.Z-N`) — are manually authored. Use a consistent title and body:

- **Title:** `Pin <component> to <tag> (<brief note>)`
- **Body checklist:**
  - What the new fork tag/pin includes
  - Link to the merged fork PR
  - Before → after pin (e.g. `tlh-vX.Y.Z-M` → `tlh-vX.Y.Z-N`)
  - Validation: `npm run validate` result

The `Install this branch` command above applies to pin PRs too. Subagents are first-party TLH code under `extensions/subagents/`, so do not open standalone subagent pin, publish, release, or fork-sync PRs; develop and validate that runtime as part of the root package per [docs/local-development.md](docs/local-development.md).

CI is defined in `.github/workflows/ci.yml`; required status checks are configured in GitHub repository rulesets, not here.

For pushes to `main` and pull requests targeting it, CI skips the macOS jobs only when every changed path is under `docs/`, `release-notes/` or `.gnosis/`, or is a root-level `*.md` file. A push to `main` also skips them when the pushed commit is a merged PR's merge commit, has the same tree as the PR head, and all three macOS checks succeeded on that head (`skipped` does not count). An equal tree alone is not enough, because PR CI tests a merge of base and head but records checks on the head: the head must also contain the pushed commit's first parent, and the PR's base must never have changed. `scripts/ci-macos-scope.mjs` owns both rules and runs macOS whenever it cannot tell.

## Releases

Follow [docs/releasing.md](docs/releasing.md).
