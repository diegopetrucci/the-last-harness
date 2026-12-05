# Releasing The Last Harness

Releases are GitHub tag based. Pushing a semver tag such as `v0.1.0` runs `.github/workflows/release.yml`, which:

1. verifies the tag commit is reachable from `origin/main`;
2. verifies the tag matches `package.json`;
3. runs the release checks;
4. builds an npm-style package tarball;
5. generates a pinned stage-0 `install.sh` asset with the tag and SHA-256 inventory for every stage-0 support fetch baked in, plus the `latest-release` update track for future updates;
6. creates a GitHub Release whose body is `release-notes/v<version>.md` plus a full-changelog link, along with release assets.

There is no `stable` branch. A release is the immutable Git tag plus its GitHub Release assets. The stage-0 release asset verifies the bytes it fetches for stage 1 before executing them; explicitly repeating that asset's baked tag is still verified, while raw source/custom-ref/custom-base installers intentionally do not reuse another tag's hashes. The stage-1 installer (`scripts/tlh-install.mjs`) and `scripts/lib/` helpers must be present in both the tag and package tarball.

The release build fails closed if the stage-0 inventory is incomplete, duplicated, unsafe, out of sync with stage 1, or points at anything other than regular checkout files. `scripts/generate-release-installer.mjs` is the single generator used by CI; do not hand-edit `dist/install.sh` or copy the old manual fallback. If a required release support file reports an integrity failure, no stage-1 code is run and the temporary support root is cleaned up; optional or bundled subagent mismatches are removed, warned about, and stage 1 continues with those resources unavailable. Recover by rerunning the official latest-release installer or a known-good pinned tag; use the isolated settings backup to roll back an install if stage 1 had already completed.

## Installer compatibility boundary

See the [installer compatibility boundary](install.md#installer-compatibility-boundary) for release-asset guarantees and supported installer paths.

Saved pre-v0.27 raw source installers are outside the current support window. Download and run the current installer:

```sh
curl -fsSL https://github.com/diegopetrucci/the-last-harness/releases/latest/download/install.sh | bash -s --
```

For pin-PR title and body conventions (PRs updating `config/default-extensions.json` fork tags), see [CONTRIBUTING.md — Pull requests and CI](../CONTRIBUTING.md#pull-requests-and-ci).

## Prepare a release

From a clean `main` branch (Node.js per `engines.node` in `package.json`):

```sh
version=0.1.0
# Skip this if package.json already has the release version.
npm version "$version" --no-git-tag-version
git diff -- package.json
```

### CHANGELOG entry rules

`CHANGELOG.md` is written at release time, not at PR time: PRs do not edit it.

Add the `## [$version] - YYYY-MM-DD` section directly below `## Unreleased` by sweeping every PR merged since the previous release tag (`git log vPREV..HEAD`, `gh pr list --state merged`) and moving any existing `## Unreleased` entries into it. Reconcile by PR number so nothing is duplicated: draft entries only for merged PRs that `## Unreleased` does not already cover.

- A terse one-line entry per change, with its PR link (one PR can appear under more than one heading).
- User-facing lines describe the symptom a user would notice, not the mechanism.
- Contributor-only changes (CI, tests, docs tooling, agent instructions) go under `### Internal`.
- Keep the existing `### Added`, `### Changed`, `### Fixed`, and `### Internal` groupings.

### Release notes and validation

After the `CHANGELOG.md` section is written, draft or edit `release-notes/v$version.md`, the user-facing release body. The TLH architect drafts it from the `CHANGELOG.md` section and the maintainer edits it; follow [`release-notes/README.md`](../release-notes/README.md). Release creation fails if this file is missing or empty.

Before validation, update release-sensitive docs that include concrete versioned install guidance or runtime pins:

- `docs/install.md`: pinned-tag install examples and the non-stable footer-label examples should use `v$version`.
- `docs/releasing.md`: keep this checklist aligned when release validation adds or removes required documentation checks.

For architect-managed work, keep implementation-ticket checks narrow and ticket-scoped, then put the exact validation steps in a separate final-validation `tk` ticket and dispatch it to `test-runner`. The ticket must contain ordered shell commands (with arguments) and/or exact adapter-shaped generic MCP inputs containing only the fields required by the selected status, discovery, search, connect, or call operation; `server`, `tool`, and `args` are optional overall, and `args` is a JSON string for tool calls. Derive the steps from `VALIDATING.md` or repository discovery; assigned MCP calls may invoke tools that change server-side state. `test-runner` executes that list and reports the outcomes without planning, editing, installing dependencies, or fixing failures. Keep dependency installation and release-preparation commands outside the execution-only runner. The release startup-performance check below is release-preparation work: run it in the primary session, not on the test-runner final-validation ticket.

Then run the aggregate validation script and release-notes check (the latter fails if `release-notes/v$version.md` is missing):

```sh
npm ci
npm run validate
node scripts/release-notes.mjs --tag "v$version" --output /tmp/tlh-release-notes.md
```

Then run the startup performance checker as release-tier manual validation:

```sh
repo="$PWD"; (cd "$(mktemp -d)" && node "$repo/scripts/check-startup-performance.mjs")
```

Run it from an empty temporary directory: from the repo root, `.pi/` project resources make Pi stop at the interactive "Trust project folder?" prompt when the checkout (for example a worktree) is untrusted, so the checker times out waiting for the header/footer. Architect-managed releases run it in the primary session because a delegated `test-runner` has no usable TTY (`setRawMode ENOENT` or a footer timeout).

Keep this separate from `npm run validate`. The checker's behavior, the release objective, and the informational every-PR budget are described in [VALIDATING.md](../VALIDATING.md#release-tier-manual-validation).

If the checker fails, investigate before release rather than treating it like a normal deterministic test failure.

Commit the release prep:

```sh
git add -A
git diff --cached --stat
git diff --cached
git commit -m "Release v$version"
```

## Tag and publish

Push `main` before pushing the tag: the release gate requires the tag commit to be reachable from `origin/main`.

```sh
git tag -a "v$version" -m "v$version"
git push origin main
git push origin "v$version"
```

After the workflow finishes, confirm the GitHub Release exists and includes:

- `install.sh` — generated stage-0 installer pinned to `v$version` and defaulting future updates to `latest-release`
- `uninstall.sh` — uninstaller script (published as-is from the repository root)
- `the-last-harness-$version.tgz` — package tarball from `npm pack`, including `scripts/tlh-install.mjs` and `scripts/lib/`

## Install checks

These are release-tier manual checks for published assets. They are separate from `npm run validate`, require a pushed tag or GitHub Release asset, and should normally stay in `--dry-run` mode so they leave no installed TLH state behind.

Latest release asset:

```sh
curl -fsSL https://github.com/diegopetrucci/the-last-harness/releases/latest/download/install.sh | bash -s -- --dry-run
```

Pinned release asset (default `latest-release` update track):

```sh
curl -fsSL "https://github.com/diegopetrucci/the-last-harness/releases/download/v$version/install.sh" | bash -s -- --dry-run
```

Raw tag fallback:

```sh
curl -fsSL "https://raw.githubusercontent.com/diegopetrucci/the-last-harness/v$version/install.sh" | bash -s -- --dry-run --ref "v$version" --track pinned-tag
```

## Manual fallback

If GitHub Actions is unavailable, create the release manually with GitHub CLI:

```sh
mkdir -p dist
node scripts/generate-release-installer.mjs --tag "v$version" --output dist/install.sh
chmod +x dist/install.sh
bash -n dist/install.sh
node scripts/release-notes.mjs --tag "v$version" --output release-notes.md
npm pack --json > pack-output.json
tarball="$(node -e "const fs = require('node:fs'); const [pkg] = JSON.parse(fs.readFileSync('pack-output.json', 'utf8')); console.log(pkg.filename);")"
gh release create "v$version" "$tarball" "dist/install.sh#install.sh" "uninstall.sh#uninstall.sh" --verify-tag --title "v$version" --notes-file release-notes.md
```
