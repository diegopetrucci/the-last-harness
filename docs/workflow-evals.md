# Workflow evals

This page describes the contributor-facing workflow eval suite for TLH repository work. It follows the issue #241 decisions: keep evals deterministic-first, keep live evals opt-in, do not add a primary-agent auto-switching gate, and do not use an LLM-as-judge gate.

These evals are repository contributor tooling only. They are not part of the packaged TLH install surface.

## Eval tiers

Use the lightest tier that answers the question you have:

| Tier                                | Default path                                                                                     | What it covers                                                                                                               | Commands                                                                                                                                                                                                           |
| ----------------------------------- | ------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Deterministic repo-local validation | Yes                                                                                              | Normal contributor and CI validation                                                                                         | `npm run validate`                                                                                                                                                                                                 |
| Deterministic workflow evals        | Yes, through targeted `node --test` commands and the normal `npm test` / `npm run validate` path | Hermetic core-workflow integration, trace-policy fixtures, live-runner and isolated-workspace behavior, and result contracts | `node --test tests/hermetic-core-workflow.test.mjs tests/evals/trace-policy/trace-policy-evals.test.mjs tests/evals/tlh-live-evals.test.mjs tests/evals/tlh-live-eval-results.test.mjs`                            |
| Live isolated evals                 | No; opt-in only                                                                                  | Real model, network, install, and interactive smoke coverage                                                                 | `node tests/evals/tlh-live-evals.mjs --list`<br>`node tests/evals/tlh-live-evals.mjs --run --scenario install-update-smoke`<br>`TLH_RUN_LIVE_EVALS=1 node tests/evals/tlh-live-evals.mjs --scenario architect-e2e` |
| Release-tier published-asset checks | No; manual only                                                                                  | Tag/release install verification                                                                                             | See [`docs/releasing.md`](./releasing.md#install-checks)                                                                                                                                                           |

## Deterministic workflow evals

`tests/hermetic-core-workflow.test.mjs` is the highest-level workflow integration check. It runs in `npm test` with a fake provider and isolated temp state (no credentials, network, or manual review), asserting orchestration boundaries rather than model quality. Run the subset with the command in the tier table above.

### Trace-policy fixtures

`tests/evals/trace-policy/trace-policy-evals.test.mjs` replays curated transcript fixtures against deterministic policy assertions. Use it when changing agent prompts, workflow rules, transcript interpretation, or policy-sensitive docs. The routing and test-runner policy it asserts are owned by `agents/` and the fixtures themselves.

For Developer and test-runner fixtures, set `metadata.verifiedInjectedTicket` to `true` only after verifying that the initial child prompt contained the valid assigned ticket body. Keep that body out of the fixture. A ticket ID alone is insufficient. Without this evidence, the checker requires a successful `tk show <id>`. A failed reread still requires the child to stop.

For test-runner fixtures, `metadata.assignedValidationSteps` records the exact ordered validation scope. Use `{ kind: "shell", command: "..." }` for a complete shell command. Generic MCP input is exact adapter-shaped gateway input with only the fields required by the selected operation; `server`, `tool`, and `args` are optional, with `args` encoded as a JSON string for tool calls. Status is `{ kind: "mcp", input: {} }`, discovery is `{ kind: "mcp", input: { server: "..." } }`, search is `{ kind: "mcp", input: { search: "..." } }`, connect is `{ kind: "mcp", input: { connect: "..." } }`, and a tool call can be `{ kind: "mcp", input: { tool: "...", args: "{\"scope\":\"working-tree\"}" } }`. Discovery, status, search, and connect calls do not need both `server` and `tool`. The legacy string-array `assignedValidationCommands` metadata remains supported for shell-only fixtures.

### Incident-to-fixture loop

Use this contributor workflow when a real TLH workflow run exposes a prompt, policy, or runtime regression. This is repo-local contributor tooling only; it does not change packaged TLH runtime behavior.

1. Capture or export the failing trace into a temp or other local-only path.
2. Normalize it with the importer.
3. Review the redacted skeleton before anything reaches the repo.
4. Add or update deterministic trace-policy fixtures.
5. Fix the underlying prompt, policy, or runtime issue.
6. Run the narrow targeted validation for the files you changed, not the full `npm run validate` on every iteration.

Example temp/local flow:

```sh
trace_dir="$(mktemp -d)"
trace_jsonl="$trace_dir/failing-trace.jsonl"
fixture_preview="$trace_dir/failing-trace.fixture.txt"

# External/local step: save or export the trace into $trace_jsonl first.
node tests/evals/trace-policy/trace-policy-fixture-importer.mjs \
  "$trace_jsonl" \
  --agent architect \
  --reject \
  > "$fixture_preview"
```

Treat the importer output as a reviewable starting point, not an auto-commit artifact.

Typical targeted validation after an incident-loop change:

- fixture/importer-only changes: `node --test tests/evals/trace-policy/trace-policy-fixture-importer.test.mjs tests/evals/trace-policy/trace-policy-evals.test.mjs`
- architect/test-runner routing or trace-policy changes: `node --test tests/evals/trace-policy/trace-policy-evals.test.mjs tests/the-last-harness-primary-agent-runtime-prompt-guidance.test.mjs tests/the-last-harness-primary-agent-runtime-delegation.test.mjs`
- live-runner/result-schema changes: run the relevant `tests/evals/tlh-live-evals*.test.mjs` file alongside the trace-policy tests

### Importer and redaction expectations

`tests/evals/trace-policy/trace-policy-fixture-importer.mjs` accepts exported JSON or JSONL traces and prints a fixture skeleton for `tests/evals/trace-policy/trace-policy-fixtures.mjs`.

- Run it only on local or temp trace exports, never on checked-in raw incident traces.
- It normalizes volatile IDs, paths, and timestamps and redacts obvious secrets, but do not assume it caught everything; manually remove remaining sensitive or irrelevant detail before the fixture enters review.

### Fixture review standards

Keep only the minimum actor/tool/output sequence that reproduces the policy decision, preserve the failure signal the assertion depends on, use the importer's normalized placeholders, and avoid raw exports or unrelated tool chatter. A fixture should read like a small regression, not a session dump.

### Related contract tests

The deterministic workflow tier also includes:

- `tests/evals/tlh-live-evals.test.mjs` for live-runner and isolated-workspace behavior coverage.
- `tests/evals/tlh-live-eval-results.test.mjs` for the structured `results.json` schema and external results-file rules.

## Live eval runner

Use live evals only when you explicitly need real runtime behavior that deterministic tests cannot provide. They are opt-in, contributor-invoked, and release-tier/manual by default.

List scenarios and prerequisites:

```sh
node tests/evals/tlh-live-evals.mjs --list
```

Run specific scenarios:

```sh
node tests/evals/tlh-live-evals.mjs --run --scenario install-update-smoke
TLH_RUN_LIVE_EVALS=1 node tests/evals/tlh-live-evals.mjs --scenario architect-e2e
```

### Safety and cleanup

Nothing runs unless you pass `--run` or set `TLH_RUN_LIVE_EVALS=1`; each run uses an isolated temp root (layout and `--artifacts-dir`/`--keep-artifacts` behavior: `node tests/evals/tlh-live-evals.mjs --help`). Cleanup is the printed `rm -rf ...` command; removing that temp root fully undoes the eval.

- Keep all live evals pointed at temp paths; never reuse real `~/.the-last-harness/agent`, `~/.pi/agent`, or normal shell wrapper paths.
- Keep secrets in environment variables or isolated config only. Do not paste them into fixture files or checked-in docs.

### Scenario modes

Current scenarios are split on purpose:

| Scenario                     | Mode            | What it checks                                                           |
| ---------------------------- | --------------- | ------------------------------------------------------------------------ |
| `architect-e2e`              | Manual scaffold | Ticketed architect-to-developer flow and orchestration-only behavior     |
| `rush-product-bug-hunter`    | Manual scaffold | Primary boundary checks for Rush, product, and bug-hunter                |
| `web-scout-network-research` | Manual scaffold | Real network research flow, citations, and secret-safe artifact handling |
| `dirty-repo-guard`           | Manual scaffold | Startup warning behavior for dirty repos                                 |
| `install-update-smoke`       | Automated       | Isolated install, `tlh defaults list`, and `tlh update` smoke coverage   |

The model/TUI scenarios remain manual because automating live provider behavior and interactive transcripts would be brittle and unsafe for normal CI.

## Results schema and scoring

Workflow eval scoring stays reviewable.

- Deterministic workflow evals are binary pass/fail from command exit status.
- Live automated scenarios are also binary pass/fail, but they additionally record detailed check results in `results.json`.
- Live manual scenarios do not pretend the runner can judge quality. They use pending rubric items and remain `prepared` until a human reviews the artifacts.

The result schema is enforced by `tests/evals/tlh-live-eval-results.test.mjs`. Use `--results-file /path/to/results.json` only when you explicitly want a redacted copy outside the temp workspace. Do not commit `results.json`, temp workspaces, or per-run score snapshots.

If a live result matters for a release or high-confidence workflow decision, rerun the same scenario and compare artifacts instead of treating one live run as definitive.

## Boundaries and non-goals

Keep workflow evals scoped to stable, reviewable signals:

- Deterministic incident regressions come first.
- Live evals remain opt-in and release-tier/manual, not part of `npm run validate` or default CI.
- No primary-agent auto-switching gate: launch the intended primary explicitly for a scenario and evaluate that run as-is.
- No LLM-as-judge gate: pass/fail comes from deterministic checks or a human reviewer reading prepared artifacts.
- Workflow evals are for contributor confidence, not for changing packaged TLH behavior or adding hidden runtime routing.

## Imported incident traces

Use the incident-to-fixture loop above instead of checking in raw exports.
