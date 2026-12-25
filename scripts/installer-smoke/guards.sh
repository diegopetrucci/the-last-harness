#!/usr/bin/env bash

assert_pi_guard_refuses() {
  local home_dir="$1" expected="$2"
  shift 2
  local output="${home_dir}/guard.log"
  mkdir -p "${home_dir}"
  if HOME="${home_dir}" "$@" >"${output}" 2>&1; then
    cat "${output}" >&2
    fail "normal Pi guard unexpectedly succeeded: $*"
  fi
  assert_contains "${output}" "${expected}"
  assert_absent "${home_dir}/.pi"
}

run_normal_pi_guard_smoke() {
  log "Running normal Pi config guard smoke check..."
  local case_dir="${TMP_ROOT}/normal-pi-guard"
  local home_dir="${case_dir}/home"
  assert_pi_guard_refuses "${home_dir}" \
    "refusing to place The Last Harness agent dir under normal Pi config root" \
    run_scrubbed_installer_env bash install.sh --dry-run \
      --agent-dir "${home_dir}/.pi/agent" --bin-dir "${case_dir}/bin"
  assert_pi_guard_refuses "${home_dir}" \
    "refusing to place The Last Harness wrapper dir under normal Pi config root" \
    run_scrubbed_installer_env bash install.sh --dry-run \
      --agent-dir "${case_dir}/agent" --bin-dir "${home_dir}/.pi/agent"
}

run_gnosis_managed_normal_pi_guard_smoke() {
  log "Running managed Gnosis normal Pi guard smoke check..."
  local case_dir="${TMP_ROOT}/gnosis-managed-guard"
  local home_dir="${case_dir}/home"
  assert_pi_guard_refuses "${home_dir}" \
    "Refusing to modify normal Pi config from The Last Harness gnosis command (agent dir)" \
    node scripts/tlh-gnosis.mjs \
      --agent-dir "${home_dir}/.pi/agent" --target "${case_dir}/target/gn" --dry-run install-managed
  assert_pi_guard_refuses "${home_dir}" \
    "Refusing to modify normal Pi config from The Last Harness gnosis command (managed gn target)" \
    node scripts/tlh-gnosis.mjs \
      --agent-dir "${case_dir}/agent" --target "${home_dir}/.pi/agent/bin/gn" --dry-run install-managed
}

run_tickets_managed_normal_pi_guard_smoke() {
  log "Running managed tk normal Pi guard smoke check..."
  local case_dir="${TMP_ROOT}/tickets-managed-guard"
  local home_dir="${case_dir}/home"
  assert_pi_guard_refuses "${home_dir}" \
    "Refusing to modify normal Pi config from The Last Harness tickets command (agent dir)" \
    node scripts/tlh-tickets.mjs \
      --agent-dir "${home_dir}/.pi/agent" --target "${case_dir}/target/tk" --dry-run install-managed
  assert_pi_guard_refuses "${home_dir}" \
    "Refusing to modify normal Pi config from The Last Harness tickets command (managed tk target)" \
    node scripts/tlh-tickets.mjs \
      --agent-dir "${case_dir}/agent" --target "${home_dir}/.pi/agent/bin/tk" --dry-run install-managed
}

run_wrapper_install_state_normal_pi_guard_smoke() {
  log "Running wrapper/install-state normal Pi guard smoke check..."
  local case_dir="${TMP_ROOT}/wrapper-state-guard"
  local home_dir="${case_dir}/home"
  assert_pi_guard_refuses "${home_dir}" \
    "refusing to modify normal Pi config from The Last Harness wrapper command (wrapper install dir)" \
    node scripts/tlh-wrapper.mjs \
      --agent-dir "${case_dir}/agent" --bin-dir "${home_dir}/.pi/agent" \
      --wrapper-name tlh --package-root "${case_dir}/package" --dry-run
  assert_pi_guard_refuses "${home_dir}" \
    "refusing to modify normal Pi config from The Last Harness wrapper command (wrapper path)" \
    node scripts/tlh-wrapper.mjs \
      --agent-dir "${case_dir}/agent" --bin-dir "${case_dir}/bin" \
      --wrapper-name "../home/.pi/agent/tlh" --package-root "${case_dir}/package" --dry-run
  assert_pi_guard_refuses "${home_dir}" \
    "refusing to modify normal Pi config from The Last Harness install-state command (state path)" \
    node scripts/tlh-install-state.mjs --state-path "${home_dir}/.pi/agent/tlh/install-state.json" \
      --repo diegopetrucci/the-last-harness --ref main --track ref \
      --package-source git:github.com/diegopetrucci/the-last-harness@main --package-source-is-default true \
      --raw-base https://example.invalid/raw \
      --agent-dir "${case_dir}/agent" --bin-dir "${case_dir}/bin" \
      --wrapper-name tlh --dry-run
}
