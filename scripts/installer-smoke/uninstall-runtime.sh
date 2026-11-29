#!/usr/bin/env bash

run_uninstall_dry_run_pi_smoke() {
  log "Running uninstall.sh --dry-run piInstalledByTlh smoke check..."
  local case_dir="${TMP_ROOT}/uninstall-dry-run-pi"
  local stdout_file="${case_dir}/stdout.log"
  local stderr_file="${case_dir}/stderr.log"
  local combined_file="${case_dir}/combined.log"
  mkdir -p "${case_dir}"

  # ── piInstalledByTlh:true + origin=created marker → rm -rf plan ──────────
  local true_agent="${case_dir}/pi-true/agent"
  local true_runtime="${case_dir}/pi-true/runtime"
  mkdir -p "${true_agent}/tlh"
  write_tlh_pi_runtime "${true_runtime}"
  write_tlh_runtime_marker "${true_runtime}" created
  cat >"${true_agent}/tlh/install-state.json" <<'EOF_UNINSTALL_STATE_TRUE'
{
  "schemaVersion": 1,
  "repo": "diegopetrucci/the-last-harness",
  "piInstalledByTlh": true
}
EOF_UNINSTALL_STATE_TRUE

  bash uninstall.sh --dry-run --agent-dir "${true_agent}" --bin-dir "${case_dir}/bin-true" >"${stdout_file}" 2>"${stderr_file}"
  combine_output "${stdout_file}" "${stderr_file}" "${combined_file}"
  assert_contains "${combined_file}" "would remove private runtime: rm -rf ${true_runtime}"

  # ── piInstalledByTlh:true + origin=migrated marker → npm uninstall plan ──
  local migrated_agent="${case_dir}/pi-migrated/agent"
  local migrated_runtime="${case_dir}/pi-migrated/runtime"
  mkdir -p "${migrated_agent}/tlh"
  write_tlh_pi_runtime "${migrated_runtime}"
  write_tlh_runtime_marker "${migrated_runtime}" migrated
  cat >"${migrated_agent}/tlh/install-state.json" <<'EOF_UNINSTALL_STATE_MIGRATED'
{
  "schemaVersion": 1,
  "repo": "diegopetrucci/the-last-harness",
  "piInstalledByTlh": true
}
EOF_UNINSTALL_STATE_MIGRATED

  : >"${stdout_file}"
  : >"${stderr_file}"
  bash uninstall.sh --dry-run --agent-dir "${migrated_agent}" --bin-dir "${case_dir}/bin-migrated" >"${stdout_file}" 2>"${stderr_file}"
  combine_output "${stdout_file}" "${stderr_file}" "${combined_file}"
  assert_contains "${combined_file}" "would remove migrated TLH pi from shared runtime (npm): npm uninstall -g --ignore-scripts --prefix \"${migrated_runtime}\" @earendil-works/pi-coding-agent"
  assert_not_contains "${combined_file}" "would remove private runtime: rm -rf ${migrated_runtime}"

  # ── piInstalledByTlh:true + unmarked runtime → plan shows skip ────────────
  local unmarked_agent="${case_dir}/pi-unmarked/agent"
  local unmarked_runtime="${case_dir}/pi-unmarked/runtime"
  mkdir -p "${unmarked_agent}/tlh"
  write_tlh_pi_runtime "${unmarked_runtime}"
  cat >"${unmarked_agent}/tlh/install-state.json" <<'EOF_UNINSTALL_STATE_UNMARKED'
{
  "schemaVersion": 1,
  "repo": "diegopetrucci/the-last-harness",
  "piInstalledByTlh": true
}
EOF_UNINSTALL_STATE_UNMARKED

  : >"${stdout_file}"
  : >"${stderr_file}"
  bash uninstall.sh --dry-run --agent-dir "${unmarked_agent}" --bin-dir "${case_dir}/bin-unmarked" >"${stdout_file}" 2>"${stderr_file}"
  combine_output "${stdout_file}" "${stderr_file}" "${combined_file}"
  assert_contains "${combined_file}" "would skip pi/runtime removal"
  assert_contains "${combined_file}" "${unmarked_runtime} looks like a TLH pi runtime but has no valid TLH runtime ownership marker"

  # ── origin=migrated marker overrides piInstalledByTlh:false → npm uninstall plan ──
  local migrated_false_agent="${case_dir}/pi-migrated-false/agent"
  local migrated_false_runtime="${case_dir}/pi-migrated-false/runtime"
  mkdir -p "${migrated_false_agent}/tlh"
  write_tlh_pi_runtime "${migrated_false_runtime}"
  write_tlh_runtime_marker "${migrated_false_runtime}" migrated
  cat >"${migrated_false_agent}/tlh/install-state.json" <<'EOF_UNINSTALL_STATE_MIGRATED_FALSE'
{
  "schemaVersion": 1,
  "repo": "diegopetrucci/the-last-harness",
  "piInstalledByTlh": false
}
EOF_UNINSTALL_STATE_MIGRATED_FALSE

  : >"${stdout_file}"
  : >"${stderr_file}"
  bash uninstall.sh --dry-run --agent-dir "${migrated_false_agent}" --bin-dir "${case_dir}/bin-migrated-false" >"${stdout_file}" 2>"${stderr_file}"
  combine_output "${stdout_file}" "${stderr_file}" "${combined_file}"
  assert_contains "${combined_file}" "would remove migrated TLH pi from shared runtime (npm): npm uninstall -g --ignore-scripts --prefix \"${migrated_false_runtime}\" @earendil-works/pi-coding-agent"
  assert_not_contains "${combined_file}" "would skip pi/runtime removal (install-state: piInstalledByTlh=false)"
  assert_not_contains "${combined_file}" "would remove private runtime: rm -rf ${migrated_false_runtime}"

  # ── piInstalledByTlh:false → plan shows skip ──────────────────────────────
  local false_agent="${case_dir}/pi-false/agent"
  mkdir -p "${false_agent}/tlh"
  cat >"${false_agent}/tlh/install-state.json" <<'EOF_UNINSTALL_STATE_FALSE'
{
  "schemaVersion": 1,
  "repo": "diegopetrucci/the-last-harness",
  "piInstalledByTlh": false
}
EOF_UNINSTALL_STATE_FALSE

  : >"${stdout_file}"
  : >"${stderr_file}"
  bash uninstall.sh --dry-run --agent-dir "${false_agent}" --bin-dir "${case_dir}/bin-false" >"${stdout_file}" 2>"${stderr_file}"
  combine_output "${stdout_file}" "${stderr_file}" "${combined_file}"
  assert_contains "${combined_file}" "would skip pi/runtime removal (install-state: piInstalledByTlh=false)"

  # ── install-state field missing → plan shows skip ────────────────────────
  local absent_agent="${case_dir}/pi-absent/agent"
  mkdir -p "${absent_agent}/tlh"
  cat >"${absent_agent}/tlh/install-state.json" <<'EOF_UNINSTALL_STATE_ABSENT'
{
  "schemaVersion": 1,
  "repo": "diegopetrucci/the-last-harness"
}
EOF_UNINSTALL_STATE_ABSENT

  : >"${stdout_file}"
  : >"${stderr_file}"
  bash uninstall.sh --dry-run --agent-dir "${absent_agent}" --bin-dir "${case_dir}/bin-absent" >"${stdout_file}" 2>"${stderr_file}"
  combine_output "${stdout_file}" "${stderr_file}" "${combined_file}"
  assert_contains "${combined_file}" "would skip pi/runtime removal (install-state absent or piInstalledByTlh field missing)"
}

run_uninstall_flag_override_smoke() {
  log "Running uninstall.sh flag override smoke check..."
  local case_dir="${TMP_ROOT}/uninstall-flag-override"
  local stdout_file="${case_dir}/stdout.log"
  local stderr_file="${case_dir}/stderr.log"
  local combined_file="${case_dir}/combined.log"
  local status=0
  mkdir -p "${case_dir}"

  # ── valid-marker runtime with piInstalledByTlh=false and --force-include-pi ────
  # The marker is now authoritative; --force-include-pi is redundant for a marked
  # runtime but must not conflict.  Runtime removal is planned in both cases.
  local force_agent="${case_dir}/force-include/agent"
  local force_runtime="${case_dir}/force-include/runtime"
  mkdir -p "${force_agent}/tlh"
  # Seed the TLH pi layout and origin=created marker so the runtime-removal path is eligible.
  write_tlh_pi_runtime "${force_runtime}"
  write_tlh_runtime_marker "${force_runtime}" created
  cat >"${force_agent}/tlh/install-state.json" <<'EOF_FORCE_STATE'
{
  "schemaVersion": 1,
  "repo": "diegopetrucci/the-last-harness",
  "piInstalledByTlh": false
}
EOF_FORCE_STATE

  bash uninstall.sh --dry-run --force-include-pi --agent-dir "${force_agent}" --bin-dir "${case_dir}/bin-force" >"${stdout_file}" 2>"${stderr_file}"
  combine_output "${stdout_file}" "${stderr_file}" "${combined_file}"
  assert_contains "${combined_file}" "would remove private runtime: rm -rf ${force_runtime}"

  # ── --keep-pi overrides piInstalledByTlh=true → skips pi ─────────────────
  local keep_agent="${case_dir}/keep-pi/agent"
  mkdir -p "${keep_agent}/tlh"
  cat >"${keep_agent}/tlh/install-state.json" <<'EOF_KEEP_STATE'
{
  "schemaVersion": 1,
  "repo": "diegopetrucci/the-last-harness",
  "piInstalledByTlh": true
}
EOF_KEEP_STATE

  : >"${stdout_file}"
  : >"${stderr_file}"
  bash uninstall.sh --dry-run --keep-pi --agent-dir "${keep_agent}" --bin-dir "${case_dir}/bin-keep" >"${stdout_file}" 2>"${stderr_file}"
  combine_output "${stdout_file}" "${stderr_file}" "${combined_file}"
  assert_contains "${combined_file}" "would skip pi/runtime removal (--keep-pi flag)"

  # ── both flags together → exit 2 with conflict message ───────────────────
  local conflict_agent="${case_dir}/conflict/agent"
  mkdir -p "${conflict_agent}"
  : >"${stdout_file}"
  : >"${stderr_file}"
  set +e
  bash uninstall.sh --dry-run --force-include-pi --keep-pi --agent-dir "${conflict_agent}" --bin-dir "${case_dir}/bin-conflict" >"${stdout_file}" 2>"${stderr_file}"
  status=$?
  set -e
  combine_output "${stdout_file}" "${stderr_file}" "${combined_file}"
  if [[ "${status}" -ne 2 ]]; then
    cat "${combined_file}" >&2
    fail "mutually exclusive flags did not exit with code 2 (got ${status})"
  fi
  assert_contains "${combined_file}" "--force-include-pi and --keep-pi are mutually exclusive"
}

run_uninstall_normal_pi_guard_smoke() {
  log "Running uninstall.sh normal Pi config guard smoke check..."
  local case_dir="${TMP_ROOT}/uninstall-normal-pi-guard"
  local home_dir="${case_dir}/home"
  local stdout_file="${case_dir}/stdout.log"
  local stderr_file="${case_dir}/stderr.log"
  local combined_file="${case_dir}/combined.log"
  local status=0
  mkdir -p "${home_dir}"

  # Case: --agent-dir inside ~/.pi
  set +e
  HOME="${home_dir}" bash uninstall.sh --dry-run --agent-dir "${home_dir}/.pi/agent" --bin-dir "${case_dir}/bin" >"${stdout_file}" 2>"${stderr_file}"
  status=$?
  set -e
  combine_output "${stdout_file}" "${stderr_file}" "${combined_file}"
  if [[ "${status}" -eq 0 ]]; then
    cat "${combined_file}" >&2
    fail "uninstall.sh --agent-dir guard unexpectedly succeeded"
  fi
  assert_contains "${combined_file}" "refusing to operate: --agent-dir is inside normal Pi config root"
  assert_absent "${home_dir}/.pi"

  # Case: --bin-dir inside ~/.pi
  set +e
  HOME="${home_dir}" bash uninstall.sh --dry-run --agent-dir "${case_dir}/agent" --bin-dir "${home_dir}/.pi/agent" >"${stdout_file}" 2>"${stderr_file}"
  status=$?
  set -e
  combine_output "${stdout_file}" "${stderr_file}" "${combined_file}"
  if [[ "${status}" -eq 0 ]]; then
    cat "${combined_file}" >&2
    fail "uninstall.sh --bin-dir guard unexpectedly succeeded"
  fi
  assert_contains "${combined_file}" "refusing to operate: --bin-dir is inside normal Pi config root"
  assert_absent "${home_dir}/.pi"

  # Case: --wrapper-name with path traversal resolving inside ~/.pi
  # BIN_DIR is set to home_dir/bin (not inside ~/.pi); WRAPPER_NAME contains
  # '../' so that BIN_DIR/WRAPPER_NAME resolves to home_dir/.pi/agent/settings.json.
  set +e
  HOME="${home_dir}" bash uninstall.sh --dry-run --agent-dir "${case_dir}/agent" --bin-dir "${home_dir}/bin" --wrapper-name "../.pi/agent/settings.json" >"${stdout_file}" 2>"${stderr_file}"
  status=$?
  set -e
  combine_output "${stdout_file}" "${stderr_file}" "${combined_file}"
  if [[ "${status}" -eq 0 ]]; then
    cat "${combined_file}" >&2
    fail "uninstall.sh wrapper-path traversal guard unexpectedly succeeded"
  fi
  assert_contains "${combined_file}" "refusing to operate: resolved wrapper path is inside normal Pi config root"
  assert_absent "${home_dir}/.pi"
}

run_uninstall_case_alias_guard_smoke() {
  log "Running uninstall.sh case-aliased normal Pi guard smoke check..."
  local case_dir="${TMP_ROOT}/uninstall-case-alias-guard"
  local home_dir="${case_dir}/home"
  local stdout_file="${case_dir}/stdout.log"
  local stderr_file="${case_dir}/stderr.log"
  local combined_file="${case_dir}/combined.log"
  local status=0
  local normal_pi_root="${home_dir}/.pi"
  local normal_pi_agent="${normal_pi_root}/agent"
  local aliased_agent="${home_dir}/.PI/agent"
  local aliased_missing="${home_dir}/.PI/agent/nonexistent/suffix"
  local bin_dir="${case_dir}/bin"
  local marker="${normal_pi_agent}/tlh/install-state.json"

  mkdir -p "${normal_pi_agent}"
  write_tlh_install_state "${normal_pi_agent}" true
  assert_safe_uninstall_smoke_paths "${aliased_agent}" "${bin_dir}"

  if case_alias_smoke_supported "${normal_pi_root}" "${home_dir}/.PI"; then
    # An existing marker must not turn an aliased normal Pi path into an
    # uninstall target; the guard runs before ownership planning.
    set +e
    HOME="${home_dir}" bash uninstall.sh --dry-run --agent-dir "${aliased_agent}" --bin-dir "${bin_dir}" >"${stdout_file}" 2>"${stderr_file}"
    status=$?
    set -e
    combine_output "${stdout_file}" "${stderr_file}" "${combined_file}"
    if [[ "${status}" -eq 0 ]]; then
      cat "${combined_file}" >&2
      fail "uninstall.sh accepted a case-aliased normal Pi path with a TLH marker"
    fi
    assert_contains "${combined_file}" "refusing to operate: --agent-dir is inside normal Pi config root"
    assert_not_contains "${combined_file}" "would run: rm -rf"
    assert_present "${marker}"

    # The same physical alias remains protected without an ownership marker;
    # ownership is never a substitute for the normal Pi path guard.
    rm -f "${marker}"
    : >"${stdout_file}"
    : >"${stderr_file}"
    set +e
    HOME="${home_dir}" bash uninstall.sh --dry-run --agent-dir "${aliased_agent}" --bin-dir "${bin_dir}" >"${stdout_file}" 2>"${stderr_file}"
    status=$?
    set -e
    combine_output "${stdout_file}" "${stderr_file}" "${combined_file}"
    if [[ "${status}" -eq 0 ]]; then
      cat "${combined_file}" >&2
      fail "uninstall.sh accepted a case-aliased normal Pi path without a TLH marker"
    fi
    assert_contains "${combined_file}" "refusing to operate: --agent-dir is inside normal Pi config root"
    assert_not_contains "${combined_file}" "would run: rm -rf"
    assert_present "${normal_pi_agent}"

    # Missing suffixes are also protected once an existing aliased root gives
    # us filesystem identity evidence; no lowercasing is needed or attempted.
    : >"${stdout_file}"
    : >"${stderr_file}"
    set +e
    HOME="${home_dir}" bash uninstall.sh --dry-run --agent-dir "${aliased_missing}" --bin-dir "${bin_dir}" >"${stdout_file}" 2>"${stderr_file}"
    status=$?
    set -e
    combine_output "${stdout_file}" "${stderr_file}" "${combined_file}"
    if [[ "${status}" -eq 0 ]]; then
      cat "${combined_file}" >&2
      fail "uninstall.sh accepted a case-aliased normal Pi path with a missing suffix"
    fi
    assert_contains "${combined_file}" "refusing to operate: --agent-dir is inside normal Pi config root"
    assert_not_contains "${combined_file}" "would run: rm -rf"
    assert_absent "${home_dir}/.PI/agent/nonexistent"
  else
    # On a case-sensitive filesystem, create a genuinely distinct .PI tree and
    # prove that the guard does not blanket-lowercase its path.
    mkdir -p "${home_dir}/.PI/agent"
    write_tlh_install_state "${home_dir}/.PI/agent" true
    : >"${stdout_file}"
    : >"${stderr_file}"
    HOME="${home_dir}" bash uninstall.sh --dry-run --agent-dir "${aliased_agent}" --bin-dir "${bin_dir}" >"${stdout_file}" 2>"${stderr_file}"
    combine_output "${stdout_file}" "${stderr_file}" "${combined_file}"
    assert_not_contains "${combined_file}" "refusing to operate: --agent-dir is inside normal Pi config root"
    assert_contains "${combined_file}" "would run: rm -rf ${aliased_agent}"
    assert_present "${home_dir}/.PI/agent/tlh/install-state.json"
  fi
}

run_uninstall_dangerous_agent_dir_smoke() {
  log "Running uninstall.sh dangerous-agent-dir smoke check..."
  local case_dir="${TMP_ROOT}/uninstall-dangerous-agent-dir"
  local home_dir="${case_dir}/home"
  local stdout_file="${case_dir}/stdout.log"
  local stderr_file="${case_dir}/stderr.log"
  local combined_file="${case_dir}/combined.log"
  local status=0
  mkdir -p "${home_dir}"

  set +e
  HOME="${home_dir}" bash uninstall.sh --dry-run --agent-dir / --bin-dir "${case_dir}/bin-root" >"${stdout_file}" 2>"${stderr_file}"
  status=$?
  set -e
  combine_output "${stdout_file}" "${stderr_file}" "${combined_file}"

  if [[ "${status}" -eq 0 ]]; then
    cat "${combined_file}" >&2
    fail "uninstall.sh dangerous / --agent-dir smoke unexpectedly succeeded"
  fi
  assert_contains "${combined_file}" "refusing dangerous recursive --agent-dir target: /"
  assert_not_contains "${combined_file}" "would run: rm -rf /"

  : >"${stdout_file}"
  : >"${stderr_file}"
  set +e
  HOME="${home_dir}" bash uninstall.sh --dry-run --agent-dir "${home_dir}" --bin-dir "${case_dir}/bin-home" >"${stdout_file}" 2>"${stderr_file}"
  status=$?
  set -e
  combine_output "${stdout_file}" "${stderr_file}" "${combined_file}"

  if [[ "${status}" -eq 0 ]]; then
    cat "${combined_file}" >&2
    fail "uninstall.sh dangerous HOME --agent-dir smoke unexpectedly succeeded"
  fi
  assert_contains "${combined_file}" "refusing dangerous recursive --agent-dir target: ${home_dir}"
  assert_not_contains "${combined_file}" "would run: rm -rf ${home_dir}"
}

run_uninstall_home_alias_guard_smoke() {
  log "Running uninstall.sh HOME/ancestor alias and path-parity smoke checks..."
  local case_dir="${TMP_ROOT}/uninstall-home-alias"
  local stdout_file="${case_dir}/stdout.log"
  local stderr_file="${case_dir}/stderr.log"
  local combined_file="${case_dir}/combined.log"
  local status=0
  mkdir -p "${case_dir}"

  # ── Default path through a symlinked HOME: dry-run, installer parity, real run ──
  local default_real_home="${case_dir}/default-real-home"
  local default_home_alias="${case_dir}/default-home-link"
  local default_agent="${default_real_home}/.the-last-harness/agent"
  local default_runtime="${default_real_home}/.the-last-harness/runtime"
  local default_wrapper="${default_real_home}/.local/bin/tlh"
  local default_wrapper_compare=""
  mkdir -p "${default_real_home}"
  ln -s "${default_real_home}" "${default_home_alias}"
  write_tlh_install_state "${default_agent}" true
  write_tlh_pi_runtime "${default_runtime}"
  write_tlh_runtime_marker "${default_runtime}" created
  write_managed_wrapper "${default_wrapper}"
  default_wrapper_compare="$(cd "$(dirname "${default_wrapper}")" >/dev/null 2>&1 && pwd -P)/tlh"

  set +e
  HOME="${default_home_alias}" run_scrubbed_installer_env bash -s -- --dry-run --ref v0.45.0 --track pinned-tag --no-settings --no-wrapper <install.sh >"${stdout_file}" 2>"${stderr_file}"
  status=$?
  set -e
  combine_output "${stdout_file}" "${stderr_file}" "${combined_file}"
  if [[ "${status}" -ne 0 ]]; then
    cat "${combined_file}" >&2
    fail "installer dry-run rejected a symlinked HOME"
  fi
  assert_contains "${combined_file}" "Isolated profile: ${default_home_alias}/.the-last-harness/agent"

  : >"${stdout_file}"
  : >"${stderr_file}"
  HOME="${default_home_alias}" bash uninstall.sh --dry-run >"${stdout_file}" 2>"${stderr_file}"
  combine_output "${stdout_file}" "${stderr_file}" "${combined_file}"
  assert_contains "${combined_file}" "would run: rm -f ${default_wrapper_compare}"
  assert_contains "${combined_file}" "would run: rm -rf ${default_home_alias}/.the-last-harness/agent"
  assert_contains "${combined_file}" "would remove private runtime: rm -rf ${default_home_alias}/.the-last-harness/runtime"

  : >"${stdout_file}"
  : >"${stderr_file}"
  set +e
  HOME="${default_home_alias}" bash uninstall.sh >"${stdout_file}" 2>"${stderr_file}"
  status=$?
  set -e
  combine_output "${stdout_file}" "${stderr_file}" "${combined_file}"
  if [[ "${status}" -ne 0 ]]; then
    cat "${combined_file}" >&2
    fail "uninstall.sh rejected a symlinked HOME during real removal"
  fi
  assert_absent "${default_agent}"
  assert_absent "${default_runtime}"
  assert_absent "${default_wrapper}"

  # ── HOME with a symlinked ancestor: the alias is on HOME's lexical path ───────
  local ancestor_real_parent="${case_dir}/ancestor-real-parent"
  local ancestor_parent_alias="${case_dir}/ancestor-parent-link"
  local ancestor_real_home="${ancestor_real_parent}/home"
  local ancestor_home_alias="${ancestor_parent_alias}/home"
  local ancestor_agent="${ancestor_real_home}/.the-last-harness/agent"
  local ancestor_runtime="${ancestor_real_home}/.the-last-harness/runtime"
  local ancestor_wrapper="${ancestor_real_home}/.local/bin/tlh"
  local ancestor_wrapper_compare=""
  mkdir -p "${ancestor_real_home}"
  ln -s "${ancestor_real_parent}" "${ancestor_parent_alias}"
  write_tlh_install_state "${ancestor_agent}" true
  write_tlh_pi_runtime "${ancestor_runtime}"
  write_tlh_runtime_marker "${ancestor_runtime}" created
  write_managed_wrapper "${ancestor_wrapper}"
  ancestor_wrapper_compare="$(cd "$(dirname "${ancestor_wrapper}")" >/dev/null 2>&1 && pwd -P)/tlh"

  : >"${stdout_file}"
  : >"${stderr_file}"
  set +e
  HOME="${ancestor_home_alias}" run_scrubbed_installer_env bash -s -- --dry-run --ref v0.45.0 --track pinned-tag --no-settings --no-wrapper <install.sh >"${stdout_file}" 2>"${stderr_file}"
  status=$?
  set -e
  combine_output "${stdout_file}" "${stderr_file}" "${combined_file}"
  if [[ "${status}" -ne 0 ]]; then
    cat "${combined_file}" >&2
    fail "installer dry-run rejected a symlinked HOME ancestor"
  fi
  assert_contains "${combined_file}" "Isolated profile: ${ancestor_home_alias}/.the-last-harness/agent"

  : >"${stdout_file}"
  : >"${stderr_file}"
  HOME="${ancestor_home_alias}" bash uninstall.sh --dry-run >"${stdout_file}" 2>"${stderr_file}"
  combine_output "${stdout_file}" "${stderr_file}" "${combined_file}"
  assert_contains "${combined_file}" "would run: rm -f ${ancestor_wrapper_compare}"
  assert_contains "${combined_file}" "would run: rm -rf ${ancestor_home_alias}/.the-last-harness/agent"
  assert_contains "${combined_file}" "would remove private runtime: rm -rf ${ancestor_home_alias}/.the-last-harness/runtime"

  : >"${stdout_file}"
  : >"${stderr_file}"
  set +e
  HOME="${ancestor_home_alias}" bash uninstall.sh >"${stdout_file}" 2>"${stderr_file}"
  status=$?
  set -e
  combine_output "${stdout_file}" "${stderr_file}" "${combined_file}"
  if [[ "${status}" -ne 0 ]]; then
    cat "${combined_file}" >&2
    fail "uninstall.sh rejected a symlinked HOME ancestor during real removal"
  fi
  assert_absent "${ancestor_agent}"
  assert_absent "${ancestor_runtime}"
  assert_absent "${ancestor_wrapper}"

  # ── Canonical explicit path remains the documented workaround/parity path ────
  local canonical_home="${case_dir}/canonical-home"
  local canonical_agent="${case_dir}/canonical/profile/agent"
  local canonical_bin="${case_dir}/canonical/bin"
  local canonical_wrapper_compare=""
  mkdir -p "${canonical_home}" "${canonical_bin}"
  write_tlh_install_state "${canonical_agent}" false
  write_managed_wrapper "${canonical_bin}/tlh"
  canonical_wrapper_compare="$(cd "${canonical_bin}" >/dev/null 2>&1 && pwd -P)/tlh"

  : >"${stdout_file}"
  : >"${stderr_file}"
  set +e
  HOME="${canonical_home}" run_scrubbed_installer_env bash -s -- --dry-run --no-settings --no-wrapper --agent-dir "${canonical_agent}" --bin-dir "${canonical_bin}" <install.sh >"${stdout_file}" 2>"${stderr_file}"
  status=$?
  set -e
  combine_output "${stdout_file}" "${stderr_file}" "${combined_file}"
  if [[ "${status}" -ne 0 ]]; then
    cat "${combined_file}" >&2
    fail "installer dry-run rejected a canonical explicit agent path"
  fi
  assert_contains "${combined_file}" "Isolated profile: ${canonical_agent}"

  : >"${stdout_file}"
  : >"${stderr_file}"
  HOME="${canonical_home}" bash uninstall.sh --dry-run --agent-dir "${canonical_agent}" --bin-dir "${canonical_bin}" >"${stdout_file}" 2>"${stderr_file}"
  combine_output "${stdout_file}" "${stderr_file}" "${combined_file}"
  assert_contains "${combined_file}" "would run: rm -f ${canonical_wrapper_compare}"
  assert_contains "${combined_file}" "would run: rm -rf ${canonical_agent}"

  : >"${stdout_file}"
  : >"${stderr_file}"
  HOME="${canonical_home}" bash uninstall.sh --agent-dir "${canonical_agent}" --bin-dir "${canonical_bin}" >"${stdout_file}" 2>"${stderr_file}"
  assert_absent "${canonical_agent}"
  assert_absent "${canonical_bin}/tlh"

  # ── Unrelated explicit aliases remain rejected; installer acceptance is not
  #    deletion authority. The alias target is a physical ancestor of HOME but
  #    is outside HOME's lexical path. The canonical explicit path above is the
  #    workaround.
  local unrelated_home_root="${case_dir}/unrelated-home-root"
  local unrelated_home="${unrelated_home_root}/home"
  local unrelated_target="${unrelated_home_root}"
  local unrelated_alias="${case_dir}/unrelated-link"
  local unrelated_agent="${unrelated_alias}/profile/agent"
  local unrelated_bin="${case_dir}/unrelated-bin"
  mkdir -p "${unrelated_home}" "${unrelated_bin}"
  ln -s "${unrelated_target}" "${unrelated_alias}"
  write_tlh_install_state "${unrelated_target}/profile/agent" false

  : >"${stdout_file}"
  : >"${stderr_file}"
  set +e
  HOME="${unrelated_home}" run_scrubbed_installer_env bash -s -- --dry-run --no-settings --no-wrapper --agent-dir "${unrelated_agent}" --bin-dir "${unrelated_bin}" <install.sh >"${stdout_file}" 2>"${stderr_file}"
  status=$?
  set -e
  combine_output "${stdout_file}" "${stderr_file}" "${combined_file}"
  if [[ "${status}" -ne 0 ]]; then
    cat "${combined_file}" >&2
    fail "installer dry-run unexpectedly rejected an unrelated explicit alias"
  fi

  : >"${stdout_file}"
  : >"${stderr_file}"
  set +e
  HOME="${unrelated_home}" bash uninstall.sh --dry-run --agent-dir "${unrelated_agent}" --bin-dir "${unrelated_bin}" >"${stdout_file}" 2>"${stderr_file}"
  status=$?
  set -e
  combine_output "${stdout_file}" "${stderr_file}" "${combined_file}"
  if [[ "${status}" -eq 0 ]]; then
    cat "${combined_file}" >&2
    fail "uninstall.sh accepted an unrelated explicit alias"
  fi
  assert_contains "${combined_file}" "refusing to operate: --agent-dir traverses symlinked parent component (${unrelated_alias})"
  assert_present "${unrelated_target}/profile/agent/tlh/install-state.json"

  # ── Symlinked profile descendants, normal Pi aliases, and dangerous targets ──
  local descendant_home="${case_dir}/descendant-home"
  local descendant_target="${case_dir}/descendant-target"
  local descendant_link="${descendant_home}/.the-last-harness-profile-link"
  local descendant_agent="${descendant_link}/agent"
  mkdir -p "${descendant_home}" "${descendant_target}"
  ln -s "${descendant_target}" "${descendant_link}"
  write_tlh_install_state "${descendant_target}/agent" false

  : >"${stdout_file}"
  : >"${stderr_file}"
  set +e
  HOME="${descendant_home}" bash uninstall.sh --dry-run --agent-dir "${descendant_agent}" --bin-dir "${case_dir}/descendant-bin" >"${stdout_file}" 2>"${stderr_file}"
  status=$?
  set -e
  combine_output "${stdout_file}" "${stderr_file}" "${combined_file}"
  if [[ "${status}" -eq 0 ]]; then
    cat "${combined_file}" >&2
    fail "uninstall.sh accepted a symlinked profile descendant"
  fi
  assert_contains "${combined_file}" "refusing to operate: --agent-dir traverses symlinked parent component (${descendant_link})"
  assert_present "${descendant_target}/agent/tlh/install-state.json"

  local pi_alias_real="${case_dir}/pi-real-home"
  local pi_alias="${case_dir}/pi-home-link"
  mkdir -p "${pi_alias_real}"
  ln -s "${pi_alias_real}" "${pi_alias}"
  : >"${stdout_file}"
  : >"${stderr_file}"
  set +e
  HOME="${pi_alias}" bash uninstall.sh --dry-run --agent-dir "${pi_alias}/.pi/agent" --bin-dir "${case_dir}/pi-bin" >"${stdout_file}" 2>"${stderr_file}"
  status=$?
  set -e
  combine_output "${stdout_file}" "${stderr_file}" "${combined_file}"
  if [[ "${status}" -eq 0 ]]; then
    cat "${combined_file}" >&2
    fail "uninstall.sh accepted normal Pi config through an aliased HOME"
  fi
  assert_contains "${combined_file}" "refusing to operate: --agent-dir is inside normal Pi config root"
  assert_absent "${pi_alias_real}/.pi"

  local dangerous_real_home="${case_dir}/dangerous-real-home"
  local dangerous_home_alias="${case_dir}/dangerous-home-link"
  mkdir -p "${dangerous_real_home}"
  ln -s "${dangerous_real_home}" "${dangerous_home_alias}"
  : >"${stdout_file}"
  : >"${stderr_file}"
  set +e
  HOME="${dangerous_home_alias}" bash uninstall.sh --dry-run --agent-dir "${dangerous_home_alias}" --bin-dir "${case_dir}/dangerous-bin" >"${stdout_file}" 2>"${stderr_file}"
  status=$?
  set -e
  combine_output "${stdout_file}" "${stderr_file}" "${combined_file}"
  if [[ "${status}" -eq 0 ]]; then
    cat "${combined_file}" >&2
    fail "uninstall.sh accepted an aliased HOME recursive target"
  fi
  assert_contains "${combined_file}" "refusing dangerous recursive --agent-dir target: ${dangerous_home_alias}"
  assert_not_contains "${combined_file}" "would run: rm -rf ${dangerous_home_alias}"
}

run_uninstall_symlinked_agent_dir_smoke() {
  log "Running uninstall.sh symlinked-agent-dir smoke check..."
  local case_dir="${TMP_ROOT}/uninstall-symlinked-agent-dir"
  local stdout_file="${case_dir}/stdout.log"
  local stderr_file="${case_dir}/stderr.log"
  local combined_file="${case_dir}/combined.log"
  local status=0
  local real_agent_dir="${case_dir}/real-agent"
  local agent_symlink="${case_dir}/agent-link"
  local real_profile_root="${case_dir}/real-profile"
  local profile_symlink="${case_dir}/profile-link"
  mkdir -p "${case_dir}"

  write_tlh_install_state "${real_agent_dir}" false
  ln -s "${real_agent_dir}" "${agent_symlink}"

  set +e
  bash uninstall.sh --dry-run --agent-dir "${agent_symlink}" --bin-dir "${case_dir}/bin-agent-link" >"${stdout_file}" 2>"${stderr_file}"
  status=$?
  set -e
  combine_output "${stdout_file}" "${stderr_file}" "${combined_file}"

  if [[ "${status}" -eq 0 ]]; then
    cat "${combined_file}" >&2
    fail "uninstall.sh symlinked --agent-dir smoke unexpectedly succeeded"
  fi
  assert_contains "${combined_file}" "refusing to remove symlinked --agent-dir: ${agent_symlink}"
  assert_present "${agent_symlink}"

  mkdir -p "${real_profile_root}"
  ln -s "${real_profile_root}" "${profile_symlink}"

  : >"${stdout_file}"
  : >"${stderr_file}"
  set +e
  bash uninstall.sh --dry-run --agent-dir "${profile_symlink}/agent" --bin-dir "${case_dir}/bin-parent-link" >"${stdout_file}" 2>"${stderr_file}"
  status=$?
  set -e
  combine_output "${stdout_file}" "${stderr_file}" "${combined_file}"

  if [[ "${status}" -eq 0 ]]; then
    cat "${combined_file}" >&2
    fail "uninstall.sh symlinked parent component smoke unexpectedly succeeded"
  fi
  assert_contains "${combined_file}" "refusing to operate: --agent-dir traverses symlinked parent component (${profile_symlink})"
}

run_uninstall_missing_marker_smoke() {
  log "Running uninstall.sh missing-marker smoke check..."
  local case_dir="${TMP_ROOT}/uninstall-missing-marker"
  local agent_dir="${case_dir}/profile/agent"
  local bin_dir="${case_dir}/bin"
  local stdout_file="${case_dir}/stdout.log"
  local stderr_file="${case_dir}/stderr.log"
  local combined_file="${case_dir}/combined.log"
  local status=0
  assert_safe_uninstall_smoke_paths "${agent_dir}" "${bin_dir}"
  mkdir -p "${agent_dir}" "${bin_dir}"

  set +e
  bash uninstall.sh --dry-run --agent-dir "${agent_dir}" --bin-dir "${bin_dir}" >"${stdout_file}" 2>"${stderr_file}"
  status=$?
  set -e
  combine_output "${stdout_file}" "${stderr_file}" "${combined_file}"

  if [[ "${status}" -eq 0 ]]; then
    cat "${combined_file}" >&2
    fail "uninstall.sh missing ownership marker smoke unexpectedly succeeded"
  fi
  assert_contains "${combined_file}" "Skip agent dir removal: ${agent_dir}"
  assert_contains "${combined_file}" "no TLH install-state marker at ${agent_dir}/tlh/install-state.json"
  assert_not_contains "${combined_file}" "would run: rm -rf ${agent_dir}"
  assert_present "${agent_dir}"
}

run_uninstall_late_failure_cleanup_smoke() {
  log "Running uninstall.sh late-install-failure cleanup smoke check..."
  local case_dir="${TMP_ROOT}/uninstall-late-failure-cleanup"
  local stdout_file="${case_dir}/stdout.log"
  local stderr_file="${case_dir}/stderr.log"
  local combined_file="${case_dir}/combined.log"
  local status=0
  mkdir -p "${case_dir}/home"

  # A late first-install failure can leave an agent directory without install-state,
  # after the independently owned runtime and wrapper have already been created.
  # The agent and its sentinel must survive while the marked artifacts are removed.
  local partial_profile="${case_dir}/partial/profile"
  local partial_agent="${partial_profile}/agent"
  local partial_runtime="${partial_profile}/runtime"
  local partial_bin="${case_dir}/partial/bin"
  local partial_wrapper="${partial_bin}/tlh"
  local partial_wrapper_compare=""
  local partial_sentinel="${partial_agent}/late-failure-sentinel"
  assert_safe_uninstall_smoke_paths "${partial_agent}" "${partial_bin}"
  mkdir -p "${partial_agent}" "${partial_bin}"
  partial_wrapper_compare="$(cd "${partial_bin}" >/dev/null 2>&1 && pwd -P)/tlh"
  printf 'preserve late-failure agent data\n' >"${partial_sentinel}"
  write_tlh_pi_runtime "${partial_runtime}"
  write_tlh_runtime_marker "${partial_runtime}" created
  write_managed_wrapper "${partial_wrapper}"

  set +e
  HOME="${case_dir}/home" bash uninstall.sh --dry-run --agent-dir "${partial_agent}" --bin-dir "${partial_bin}" >"${stdout_file}" 2>"${stderr_file}"
  status=$?
  set -e
  combine_output "${stdout_file}" "${stderr_file}" "${combined_file}"
  if [[ "${status}" -eq 0 ]]; then
    cat "${combined_file}" >&2
    fail "late-failure dry-run unexpectedly reported success"
  fi
  assert_contains "${combined_file}" "Skip agent dir removal: ${partial_agent}"
  assert_contains "${combined_file}" "would run: rm -f ${partial_wrapper_compare}"
  assert_contains "${combined_file}" "would remove private runtime: rm -rf ${partial_runtime}"
  assert_not_contains "${combined_file}" "would run: rm -rf ${partial_agent}"
  assert_present "${partial_sentinel}"
  assert_present "${partial_runtime}"
  assert_present "${partial_wrapper}"

  : >"${stdout_file}"
  : >"${stderr_file}"
  set +e
  HOME="${case_dir}/home" bash uninstall.sh --agent-dir "${partial_agent}" --bin-dir "${partial_bin}" >"${stdout_file}" 2>"${stderr_file}"
  status=$?
  set -e
  combine_output "${stdout_file}" "${stderr_file}" "${combined_file}"
  if [[ "${status}" -eq 0 ]]; then
    cat "${combined_file}" >&2
    fail "late-failure real cleanup unexpectedly reported success"
  fi
  assert_contains "${combined_file}" "warning: skipping agent dir removal for ${partial_agent}"
  assert_absent "${partial_runtime}"
  assert_absent "${partial_wrapper}"
  assert_present "${partial_agent}"
  assert_present "${partial_sentinel}"
  assert_present "${partial_profile}"

  # A foreign runtime with the TLH-shaped layout and an unmanaged wrapper must
  # remain untouched, including when --force-include-pi is supplied.
  local foreign_profile="${case_dir}/foreign/profile"
  local foreign_agent="${foreign_profile}/agent"
  local foreign_runtime="${foreign_profile}/runtime"
  local foreign_bin="${case_dir}/foreign/bin"
  local foreign_wrapper="${foreign_bin}/tlh"
  local foreign_wrapper_compare=""
  local foreign_runtime_sentinel="${foreign_runtime}/foreign-sentinel"
  local foreign_agent_sentinel="${foreign_agent}/foreign-agent-sentinel"
  assert_safe_uninstall_smoke_paths "${foreign_agent}" "${foreign_bin}"
  mkdir -p "${foreign_agent}" "${foreign_bin}"
  foreign_wrapper_compare="$(cd "${foreign_bin}" >/dev/null 2>&1 && pwd -P)/tlh"
  printf 'preserve foreign agent data\n' >"${foreign_agent_sentinel}"
  write_tlh_pi_runtime "${foreign_runtime}"
  printf 'preserve foreign runtime data\n' >"${foreign_runtime_sentinel}"
  cat >"${foreign_wrapper}" <<'EOF_FOREIGN_WRAPPER'
#!/usr/bin/env bash
printf 'foreign wrapper\n'
EOF_FOREIGN_WRAPPER
  chmod +x "${foreign_wrapper}"

  : >"${stdout_file}"
  : >"${stderr_file}"
  set +e
  HOME="${case_dir}/home" bash uninstall.sh --dry-run --force-include-pi --agent-dir "${foreign_agent}" --bin-dir "${foreign_bin}" >"${stdout_file}" 2>"${stderr_file}"
  status=$?
  set -e
  combine_output "${stdout_file}" "${stderr_file}" "${combined_file}"
  if [[ "${status}" -eq 0 ]]; then
    cat "${combined_file}" >&2
    fail "foreign cleanup dry-run unexpectedly reported success"
  fi
  assert_contains "${combined_file}" "would skip pi/runtime removal"
  assert_contains "${combined_file}" "has no valid TLH runtime ownership marker"
  assert_contains "${combined_file}" "Skip wrapper removal: ${foreign_wrapper_compare}"
  assert_not_contains "${combined_file}" "would remove private runtime: rm -rf ${foreign_runtime}"
  assert_present "${foreign_runtime_sentinel}"
  assert_present "${foreign_wrapper}"

  : >"${stdout_file}"
  : >"${stderr_file}"
  set +e
  HOME="${case_dir}/home" bash uninstall.sh --force-include-pi --agent-dir "${foreign_agent}" --bin-dir "${foreign_bin}" >"${stdout_file}" 2>"${stderr_file}"
  status=$?
  set -e
  combine_output "${stdout_file}" "${stderr_file}" "${combined_file}"
  if [[ "${status}" -eq 0 ]]; then
    cat "${combined_file}" >&2
    fail "foreign cleanup unexpectedly reported success"
  fi
  assert_present "${foreign_agent_sentinel}"
  assert_present "${foreign_runtime_sentinel}"
  assert_present "${foreign_wrapper}"
}

run_uninstall_valid_marked_removal_smoke() {
  log "Running uninstall.sh valid-marked-removal smoke check..."
  local case_dir="${TMP_ROOT}/uninstall-valid-marked-removal"
  local profile_root="${case_dir}/profile"
  local agent_dir="${profile_root}/agent"
  local bin_dir="${case_dir}/bin"
  local wrapper_path
  local stdout_file="${case_dir}/stdout.log"
  local stderr_file="${case_dir}/stderr.log"
  local combined_file="${case_dir}/combined.log"
  local status=0
  assert_safe_uninstall_smoke_paths "${agent_dir}" "${bin_dir}"
  mkdir -p "${bin_dir}"
  write_tlh_install_state "${agent_dir}" false
  wrapper_path="$(cd "${bin_dir}" >/dev/null 2>&1 && pwd -P)/tlh"
  write_managed_wrapper "${wrapper_path}"

  set +e
  bash uninstall.sh --agent-dir "${agent_dir}" --bin-dir "${bin_dir}" >"${stdout_file}" 2>"${stderr_file}"
  status=$?
  set -e
  combine_output "${stdout_file}" "${stderr_file}" "${combined_file}"

  if [[ "${status}" -ne 0 ]]; then
    cat "${combined_file}" >&2
    fail "uninstall valid marked removal smoke exited with non-zero status: ${status}"
  fi
  assert_contains "${combined_file}" "Remove wrapper:      ${wrapper_path}"
  assert_contains "${combined_file}" "Remove agent dir:    ${agent_dir}"
  assert_absent "${wrapper_path}"
  assert_absent "${profile_root}"
}

run_uninstall_wrapper_ownership_smoke() {
  log "Running uninstall.sh wrapper-ownership smoke check..."
  local case_dir="${TMP_ROOT}/uninstall-wrapper-ownership"
  local profile_root="${case_dir}/profile"
  local agent_dir="${profile_root}/agent"
  local bin_dir="${case_dir}/bin"
  local wrapper_path
  local stdout_file="${case_dir}/stdout.log"
  local stderr_file="${case_dir}/stderr.log"
  local combined_file="${case_dir}/combined.log"
  local status=0
  assert_safe_uninstall_smoke_paths "${agent_dir}" "${bin_dir}"
  mkdir -p "${bin_dir}"
  write_tlh_install_state "${agent_dir}" false
  wrapper_path="$(cd "${bin_dir}" >/dev/null 2>&1 && pwd -P)/tlh"
  printf '#!/usr/bin/env bash\nprintf "unmanaged wrapper\n"\n' >"${wrapper_path}"
  chmod +x "${wrapper_path}"

  set +e
  bash uninstall.sh --agent-dir "${agent_dir}" --bin-dir "${bin_dir}" >"${stdout_file}" 2>"${stderr_file}"
  status=$?
  set -e
  combine_output "${stdout_file}" "${stderr_file}" "${combined_file}"

  if [[ "${status}" -ne 0 ]]; then
    cat "${combined_file}" >&2
    fail "uninstall unmanaged wrapper smoke exited with non-zero status: ${status}"
  fi
  assert_contains "${combined_file}" "Skip wrapper removal: ${wrapper_path}"
  assert_contains "${combined_file}" "(existing file is not managed by The Last Harness installer)"
  assert_contains "${combined_file}" "warning: skipping wrapper removal for ${wrapper_path}; existing file is not managed by The Last Harness installer"
  assert_contains "${combined_file}" "Remove agent dir:    ${agent_dir}"
  assert_present "${wrapper_path}"
  assert_absent "${profile_root}"
}

run_uninstall_dangling_profile_wrapper_symlink_smoke() {
  log "Running uninstall.sh dangling-profile-wrapper-symlink smoke check..."
  local case_dir="${TMP_ROOT}/uninstall-dangling-profile-wrapper-symlink"
  local profile_root="${case_dir}/profile"
  local agent_dir="${profile_root}/agent"
  local bin_dir="${case_dir}/bin"
  local wrapper_path
  local stdout_file="${case_dir}/stdout.log"
  local stderr_file="${case_dir}/stderr.log"
  local combined_file="${case_dir}/combined.log"
  local status=0
  assert_safe_uninstall_smoke_paths "${agent_dir}" "${bin_dir}"
  mkdir -p "${bin_dir}"
  write_tlh_install_state "${agent_dir}" false
  wrapper_path="$(cd "${bin_dir}" >/dev/null 2>&1 && pwd -P)/tlh"
  ln -s "${profile_root}/missing-wrapper-target" "${wrapper_path}"

  set +e
  bash uninstall.sh --agent-dir "${agent_dir}" --bin-dir "${bin_dir}" >"${stdout_file}" 2>"${stderr_file}"
  status=$?
  set -e
  combine_output "${stdout_file}" "${stderr_file}" "${combined_file}"

  if [[ "${status}" -ne 0 ]]; then
    cat "${combined_file}" >&2
    fail "uninstall dangling profile wrapper symlink smoke exited with non-zero status: ${status}"
  fi
  assert_contains "${combined_file}" "Remove wrapper:      ${wrapper_path}"
  assert_absent "${wrapper_path}"
  assert_absent "${profile_root}"
}

run_uninstall_unrelated_wrapper_symlink_smoke() {
  log "Running uninstall.sh unrelated-wrapper-symlink smoke check..."
  local case_dir="${TMP_ROOT}/uninstall-unrelated-wrapper-symlink"
  local profile_root="${case_dir}/profile"
  local agent_dir="${profile_root}/agent"
  local bin_dir="${case_dir}/bin"
  local wrapper_path
  local unrelated_target="${case_dir}/outside/missing-wrapper-target"
  local stdout_file="${case_dir}/stdout.log"
  local stderr_file="${case_dir}/stderr.log"
  local combined_file="${case_dir}/combined.log"
  local status=0
  assert_safe_uninstall_smoke_paths "${agent_dir}" "${bin_dir}"
  mkdir -p "${bin_dir}"
  write_tlh_install_state "${agent_dir}" false
  wrapper_path="$(cd "${bin_dir}" >/dev/null 2>&1 && pwd -P)/tlh"
  ln -s "${unrelated_target}" "${wrapper_path}"

  set +e
  bash uninstall.sh --agent-dir "${agent_dir}" --bin-dir "${bin_dir}" >"${stdout_file}" 2>"${stderr_file}"
  status=$?
  set -e
  combine_output "${stdout_file}" "${stderr_file}" "${combined_file}"

  if [[ "${status}" -ne 0 ]]; then
    cat "${combined_file}" >&2
    fail "uninstall unrelated wrapper symlink smoke exited with non-zero status: ${status}"
  fi
  assert_contains "${combined_file}" "Skip wrapper removal: ${wrapper_path}"
  assert_contains "${combined_file}" "(existing symlink target is outside the TLH profile (${unrelated_target}))"
  assert_contains "${combined_file}" "warning: skipping wrapper removal for ${wrapper_path}; existing symlink target is outside the TLH profile (${unrelated_target})"
  assert_contains "${combined_file}" "Remove agent dir:    ${agent_dir}"
  assert_present "${wrapper_path}"
  assert_absent "${profile_root}"
}

run_uninstall_piped_smoke() {
  log "Running uninstall.sh piped-stdin end-to-end smoke check..."
  local case_dir="${TMP_ROOT}/uninstall-piped"
  local profile_root="${case_dir}/profile"
  local agent_dir="${profile_root}/agent"
  local bin_dir="${case_dir}/bin"
  local stdout_file="${case_dir}/stdout.log"
  local stderr_file="${case_dir}/stderr.log"
  local combined_file="${case_dir}/combined.log"
  local status=0
  assert_safe_uninstall_smoke_paths "${agent_dir}" "${bin_dir}"
  mkdir -p "${agent_dir}/tlh" "${bin_dir}"
  cat >"${agent_dir}/tlh/install-state.json" <<'EOF_PIPED_UNINSTALL_STATE'
{
  "schemaVersion": 1,
  "repo": "diegopetrucci/the-last-harness",
  "piInstalledByTlh": false
}
EOF_PIPED_UNINSTALL_STATE
  write_managed_wrapper "${bin_dir}/tlh"

  set +e
  cat uninstall.sh | bash -s -- --agent-dir "${agent_dir}" --bin-dir "${bin_dir}" >"${stdout_file}" 2>"${stderr_file}"
  status=$?
  set -e
  combine_output "${stdout_file}" "${stderr_file}" "${combined_file}"

  if [[ "${status}" -ne 0 ]]; then
    cat "${combined_file}" >&2
    fail "uninstall piped-stdin smoke exited with non-zero status: ${status}"
  fi
  assert_absent "${bin_dir}/tlh"
  assert_absent "${profile_root}"
}

run_uninstall_runtime_ownership_smoke() {
  log "Running uninstall.sh runtime-ownership safety smoke check..."
  local case_dir="${TMP_ROOT}/uninstall-runtime-ownership"
  local stdout_file="${case_dir}/stdout.log"
  local stderr_file="${case_dir}/stderr.log"
  local combined_file="${case_dir}/combined.log"
  local status=0
  mkdir -p "${case_dir}"

  # ── Case 1: unrelated runtime sibling (no TLH layout) → NOT deleted ─────────
  # piInstalledByTlh=true but RUNTIME_DIR lacks bin/pi and lib/node_modules.
  # The uninstaller must warn and skip rather than rm -rf the unrelated dir.
  local unrelated_dir="${case_dir}/unrelated"
  local unrelated_agent="${unrelated_dir}/agent"
  local unrelated_runtime="${unrelated_dir}/runtime"
  assert_safe_uninstall_smoke_paths "${unrelated_agent}" "${case_dir}/bin-unrelated"
  write_tlh_install_state "${unrelated_agent}" true
  # Create a pre-existing runtime sibling with unrelated content (no TLH pi layout).
  mkdir -p "${unrelated_runtime}"
  printf 'pre-existing unrelated file\n' >"${unrelated_runtime}/not-tlh.txt"

  # dry-run: plan must show skip, not removal.
  bash uninstall.sh --dry-run --agent-dir "${unrelated_agent}" --bin-dir "${case_dir}/bin-unrelated" >"${stdout_file}" 2>"${stderr_file}"
  combine_output "${stdout_file}" "${stderr_file}" "${combined_file}"
  assert_contains "${combined_file}" "would skip pi/runtime removal"
  assert_contains "${combined_file}" "${unrelated_runtime}"
  assert_not_contains "${combined_file}" "would remove private runtime"

  # real run: agent dir is removed, but unrelated runtime must survive intact.
  : >"${stdout_file}"
  : >"${stderr_file}"
  bash uninstall.sh --agent-dir "${unrelated_agent}" --bin-dir "${case_dir}/bin-unrelated" >"${stdout_file}" 2>"${stderr_file}"
  assert_absent "${unrelated_agent}"
  assert_present "${unrelated_runtime}/not-tlh.txt"
  assert_present "${unrelated_runtime}"

  # ── Case 2: TLH-created runtime (proper layout + marker) → IS removed ─────
  # piInstalledByTlh=true, the runtime has the expected TLH pi layout, and the
  # origin=created ownership marker is present. The uninstaller must plan and
  # execute removal.
  local owned_dir="${case_dir}/owned"
  local owned_agent="${owned_dir}/agent"
  local owned_runtime="${owned_dir}/runtime"
  assert_safe_uninstall_smoke_paths "${owned_agent}" "${case_dir}/bin-owned"
  write_tlh_install_state "${owned_agent}" true
  write_tlh_pi_runtime "${owned_runtime}"
  write_tlh_runtime_marker "${owned_runtime}" created

  # dry-run: plan must show removal.
  : >"${stdout_file}"
  : >"${stderr_file}"
  bash uninstall.sh --dry-run --agent-dir "${owned_agent}" --bin-dir "${case_dir}/bin-owned" >"${stdout_file}" 2>"${stderr_file}"
  combine_output "${stdout_file}" "${stderr_file}" "${combined_file}"
  assert_contains "${combined_file}" "would remove private runtime: rm -rf ${owned_runtime}"

  # real run: TLH runtime must be removed.
  : >"${stdout_file}"
  : >"${stderr_file}"
  bash uninstall.sh --agent-dir "${owned_agent}" --bin-dir "${case_dir}/bin-owned" >"${stdout_file}" 2>"${stderr_file}"
  assert_absent "${owned_runtime}"

  # ── Case 3: TLH layout + co-located sentinel → NOT deleted ───────────────
  # RUNTIME_DIR has both the TLH pi layout (bin/pi + lib/node_modules/...) AND
  # an unrelated top-level file (userdata.txt).  The exclusivity check must
  # detect the sentinel and skip removal to protect the user's co-located file.
  local mixed_dir="${case_dir}/mixed"
  local mixed_agent="${mixed_dir}/agent"
  local mixed_runtime="${mixed_dir}/runtime"
  local mixed_sentinel="${mixed_runtime}/userdata.txt"
  assert_safe_uninstall_smoke_paths "${mixed_agent}" "${case_dir}/bin-mixed"
  write_tlh_install_state "${mixed_agent}" true
  write_tlh_pi_runtime "${mixed_runtime}"
  write_tlh_runtime_marker "${mixed_runtime}" created
  # Seed the co-located sentinel alongside the TLH pi layout.
  printf 'user co-located data — must survive\n' >"${mixed_sentinel}"

  # dry-run: plan must show skip, not removal.
  : >"${stdout_file}"
  : >"${stderr_file}"
  bash uninstall.sh --dry-run --agent-dir "${mixed_agent}" --bin-dir "${case_dir}/bin-mixed" >"${stdout_file}" 2>"${stderr_file}"
  combine_output "${stdout_file}" "${stderr_file}" "${combined_file}"
  assert_contains "${combined_file}" "would skip pi/runtime removal"
  assert_contains "${combined_file}" "${mixed_runtime}"
  assert_not_contains "${combined_file}" "would remove private runtime"

  # real run: agent dir is removed, but runtime dir and sentinel must survive.
  : >"${stdout_file}"
  : >"${stderr_file}"
  bash uninstall.sh --agent-dir "${mixed_agent}" --bin-dir "${case_dir}/bin-mixed" >"${stdout_file}" 2>"${stderr_file}"
  assert_absent "${mixed_agent}"
  assert_present "${mixed_sentinel}"
  assert_present "${mixed_runtime}"

  # ── Case 4: TLH layout + '..userdata' sentinel → NOT deleted ─────────────
  # Like Case 3 but the co-located file starts with '..', e.g. '..userdata'.
  # The old dual-glob '* .[!.]*' missed such names; the shopt dotglob fix must
  # catch them.  The exclusivity check must detect '..userdata' and skip removal.
  local dotdot_dir="${case_dir}/dotdot"
  local dotdot_agent="${dotdot_dir}/agent"
  local dotdot_runtime="${dotdot_dir}/runtime"
  local dotdot_sentinel="${dotdot_runtime}/..userdata"
  assert_safe_uninstall_smoke_paths "${dotdot_agent}" "${case_dir}/bin-dotdot"
  write_tlh_install_state "${dotdot_agent}" true
  write_tlh_pi_runtime "${dotdot_runtime}"
  write_tlh_runtime_marker "${dotdot_runtime}" created
  # Seed a '..userdata' sentinel alongside the TLH pi layout.
  printf 'user dotdot-named data — must survive\n' >"${dotdot_sentinel}"

  # dry-run: plan must show skip, not removal.
  : >"${stdout_file}"
  : >"${stderr_file}"
  bash uninstall.sh --dry-run --agent-dir "${dotdot_agent}" --bin-dir "${case_dir}/bin-dotdot" >"${stdout_file}" 2>"${stderr_file}"
  combine_output "${stdout_file}" "${stderr_file}" "${combined_file}"
  assert_contains "${combined_file}" "would skip pi/runtime removal"
  assert_contains "${combined_file}" "${dotdot_runtime}"
  assert_not_contains "${combined_file}" "would remove private runtime"

  # real run: agent dir is removed, but runtime dir and '..userdata' sentinel must survive.
  : >"${stdout_file}"
  : >"${stderr_file}"
  bash uninstall.sh --agent-dir "${dotdot_agent}" --bin-dir "${case_dir}/bin-dotdot" >"${stdout_file}" 2>"${stderr_file}"
  assert_absent "${dotdot_agent}"
  assert_present "${dotdot_sentinel}"
  assert_present "${dotdot_runtime}"

  # ── Case 5: migrated runtime + TLH manifest files → surgical uninstall removes manifest ─
  # origin=migrated must preserve the shared prefix and foreign packages while
  # clearing TLH's ownership marker and TLH-owned manifest files (lib/package.json
  # and lib/package-lock.json with name=="tlh-pi-runtime") after npm uninstall succeeds.
  local migrated_dir="${case_dir}/migrated"
  local migrated_agent="${migrated_dir}/agent"
  local migrated_runtime="${migrated_dir}/runtime"
  local migrated_fakebin="${migrated_dir}/fakebin"
  local migrated_npm_log="${migrated_dir}/npm.log"
  local foreign_package_dir="${migrated_runtime}/lib/node_modules/foreign-package"
  local foreign_package_file="${foreign_package_dir}/package.json"
  local migrated_lib_pkg_json="${migrated_runtime}/lib/package.json"
  local migrated_lib_pkg_lock="${migrated_runtime}/lib/package-lock.json"
  assert_safe_uninstall_smoke_paths "${migrated_agent}" "${case_dir}/bin-migrated"
  write_tlh_install_state "${migrated_agent}" true
  write_tlh_pi_runtime "${migrated_runtime}" with-manifest
  write_tlh_runtime_marker "${migrated_runtime}" migrated
  mkdir -p "${migrated_fakebin}" "${foreign_package_dir}"
  printf '{"name":"foreign-package"}\n' >"${foreign_package_file}"
  cat >"${migrated_fakebin}/npm" <<EOF_MIGRATED_NPM
#!/usr/bin/env bash
set -euo pipefail
printf '%s\n' "\$*" >"${migrated_npm_log}"
if [[ "\$#" -ne 6 || "\$1" != "uninstall" || "\$2" != "-g" || "\$3" != "--ignore-scripts" || "\$4" != "--prefix" || "\$5" != "${migrated_runtime}" || "\$6" != "@earendil-works/pi-coding-agent" ]]; then
  printf 'unexpected npm args: %s\n' "\$*" >&2
  exit 97
fi
rm -rf "${migrated_runtime}/lib/node_modules/@earendil-works/pi-coding-agent"
rm -f "${migrated_runtime}/bin/pi"
EOF_MIGRATED_NPM
  chmod +x "${migrated_fakebin}/npm"

  # dry-run: plan must show the manifest removal alongside the npm uninstall.
  : >"${stdout_file}"
  : >"${stderr_file}"
  bash uninstall.sh --dry-run --agent-dir "${migrated_agent}" --bin-dir "${case_dir}/bin-migrated" >"${stdout_file}" 2>"${stderr_file}"
  combine_output "${stdout_file}" "${stderr_file}" "${combined_file}"
  assert_contains "${combined_file}" "would remove migrated TLH pi from shared runtime (npm): npm uninstall -g --ignore-scripts --prefix \"${migrated_runtime}\" @earendil-works/pi-coding-agent"
  assert_contains "${combined_file}" "and rm -f ${migrated_runtime}/lib/package.json (TLH runtime manifest)"
  assert_contains "${combined_file}" "and rm -f ${migrated_runtime}/lib/package-lock.json (TLH runtime lock)"

  : >"${stdout_file}"
  : >"${stderr_file}"
  set +e
  PATH="${migrated_fakebin}:${PATH}" bash uninstall.sh --agent-dir "${migrated_agent}" --bin-dir "${case_dir}/bin-migrated" >"${stdout_file}" 2>"${stderr_file}"
  status=$?
  set -e
  combine_output "${stdout_file}" "${stderr_file}" "${combined_file}"
  if [[ "${status}" -ne 0 ]]; then
    cat "${combined_file}" >&2
    fail "migrated runtime uninstall smoke exited with non-zero status: ${status}"
  fi
  assert_contains "${migrated_npm_log}" "uninstall -g --ignore-scripts --prefix ${migrated_runtime} @earendil-works/pi-coding-agent"
  assert_absent "${migrated_runtime}/.tlh-runtime-owned"
  assert_absent "${migrated_runtime}/lib/node_modules/@earendil-works/pi-coding-agent"
  assert_absent "${migrated_runtime}/bin/pi"
  # TLH-owned manifest files must be removed.
  assert_absent "${migrated_lib_pkg_json}"
  assert_absent "${migrated_lib_pkg_lock}"
  # Foreign package must survive.
  assert_present "${foreign_package_file}"
  assert_present "${migrated_runtime}"

  # ── Case 6: migrated runtime with foreign lib/package.json → manifest NOT removed ─
  # When lib/package.json has a foreign "name" (not "tlh-pi-runtime"), the
  # uninstaller must skip manifest removal to protect co-located files.
  local migrated_foreign_dir="${case_dir}/migrated-foreign"
  local migrated_foreign_agent="${migrated_foreign_dir}/agent"
  local migrated_foreign_runtime="${migrated_foreign_dir}/runtime"
  local migrated_foreign_fakebin="${migrated_foreign_dir}/fakebin"
  local migrated_foreign_npm_log="${migrated_foreign_dir}/npm.log"
  local foreign_lib_pkg_json="${migrated_foreign_runtime}/lib/package.json"
  assert_safe_uninstall_smoke_paths "${migrated_foreign_agent}" "${case_dir}/bin-migrated-foreign"
  write_tlh_install_state "${migrated_foreign_agent}" true
  write_tlh_pi_runtime "${migrated_foreign_runtime}"
  write_tlh_runtime_marker "${migrated_foreign_runtime}" migrated
  # Foreign lib/package.json with a different name
  printf '{"name":"some-other-shared-runtime"}\n' >"${foreign_lib_pkg_json}"
  mkdir -p "${migrated_foreign_fakebin}"
  cat >"${migrated_foreign_fakebin}/npm" <<EOF_MIGRATED_FOREIGN_NPM
#!/usr/bin/env bash
set -euo pipefail
printf '%s\n' "\$*" >"${migrated_foreign_npm_log}"
rm -rf "${migrated_foreign_runtime}/lib/node_modules/@earendil-works/pi-coding-agent"
rm -f "${migrated_foreign_runtime}/bin/pi"
EOF_MIGRATED_FOREIGN_NPM
  chmod +x "${migrated_foreign_fakebin}/npm"

  : >"${stdout_file}"
  : >"${stderr_file}"
  set +e
  PATH="${migrated_foreign_fakebin}:${PATH}" bash uninstall.sh --agent-dir "${migrated_foreign_agent}" --bin-dir "${case_dir}/bin-migrated-foreign" >"${stdout_file}" 2>"${stderr_file}"
  status=$?
  set -e
  combine_output "${stdout_file}" "${stderr_file}" "${combined_file}"
  if [[ "${status}" -ne 0 ]]; then
    cat "${combined_file}" >&2
    fail "migrated-foreign runtime uninstall smoke exited with non-zero status: ${status}"
  fi
  # Foreign lib/package.json must survive.
  assert_present "${foreign_lib_pkg_json}"

  # ── Case 7: origin=created with staging dir → tripwire allows it, runtime removed ─
  # A leftover .tlh-runtime-staging-<uuid> dir from a crash must not trigger
  # the exclusivity tripwire.  The uninstaller must still rm -rf the runtime.
  local staging_dir="${case_dir}/staging"
  local staging_agent="${staging_dir}/agent"
  local staging_runtime="${staging_dir}/runtime"
  local staging_subdir="${staging_runtime}/.tlh-runtime-staging-test123"
  assert_safe_uninstall_smoke_paths "${staging_agent}" "${case_dir}/bin-staging"
  write_tlh_install_state "${staging_agent}" true
  write_tlh_pi_runtime "${staging_runtime}"
  write_tlh_runtime_marker "${staging_runtime}" created
  mkdir -p "${staging_subdir}"
  printf 'crashed staging remnant\n' >"${staging_subdir}/package.json"

  # dry-run: plan must show removal (not skip).
  : >"${stdout_file}"
  : >"${stderr_file}"
  bash uninstall.sh --dry-run --agent-dir "${staging_agent}" --bin-dir "${case_dir}/bin-staging" >"${stdout_file}" 2>"${stderr_file}"
  combine_output "${stdout_file}" "${stderr_file}" "${combined_file}"
  assert_contains "${combined_file}" "would remove private runtime: rm -rf ${staging_runtime}"
  assert_not_contains "${combined_file}" "would skip pi/runtime removal"

  # real run: entire runtime dir including staging subdir must be removed.
  : >"${stdout_file}"
  : >"${stderr_file}"
  bash uninstall.sh --agent-dir "${staging_agent}" --bin-dir "${case_dir}/bin-staging" >"${stdout_file}" 2>"${stderr_file}"
  assert_absent "${staging_runtime}"

  # 	at Case 8: manifest detection 	at independent per-file checks 	at
  # Each of lib/package.json and lib/package-lock.json is removed only when
  # line 1 is '{' and line 2 is '  "name": "tlh-pi-runtime",'. Other shapes
  # keep the file (fail-closed).  RUNTIME_DIR = PROFILE_ROOT/runtime, so each
  # sub-case gets its own <sub-dir>/{agent,runtime} pair.
  #
  # Shared no-op npm stub: exits 0 without modifying fs; sufficient for these
  # tests since we only need to reach the manifest-removal logic.
  local mfakebin="${case_dir}/manifest-fakebin"
  mkdir -p "${mfakebin}"
  cat >"${mfakebin}/npm" <<'EOF_MFAKE_NPM'
#!/usr/bin/env bash
set -euo pipefail
exit 0
EOF_MFAKE_NPM
  chmod +x "${mfakebin}/npm"

  # 	at 8a: nested-name package.json (name not first key) 	at kept
  # Line 2 is "version" not "name", so the check fails and the file survives.
  local m_nested="${case_dir}/m-nested"
  local m_nested_agent="${m_nested}/agent"
  local m_nested_runtime="${m_nested}/runtime"
  local m_nested_pjson="${m_nested_runtime}/lib/package.json"
  local m_nested_lock="${m_nested_runtime}/lib/package-lock.json"
  write_tlh_install_state "${m_nested_agent}" true
  write_tlh_pi_runtime "${m_nested_runtime}"
  write_tlh_runtime_marker "${m_nested_runtime}" migrated
  # Name is on line 3, not line 2 	at should be kept.
  printf '{\n  "version": "1.0.0",\n  "name": "tlh-pi-runtime",\n  "private": true\n}\n' >"${m_nested_pjson}"
  # Lock has TLH format; it will be removed (verifies independence).
  printf '{\n  "name": "tlh-pi-runtime",\n  "lockfileVersion": 3\n}\n' >"${m_nested_lock}"
  : >"${stdout_file}"
  : >"${stderr_file}"
  PATH="${mfakebin}:${PATH}" bash uninstall.sh --agent-dir "${m_nested_agent}" --bin-dir "${case_dir}/bin-m-nested" >"${stdout_file}" 2>"${stderr_file}"
  combine_output "${stdout_file}" "${stderr_file}" "${combined_file}"
  assert_present "${m_nested_pjson}"
  assert_absent "${m_nested_lock}"

  # 	at 8b: malformed JSON package.json 	at kept
  # Second line does not match '  "name": "tlh-pi-runtime",' so file is kept.
  local m_bad="${case_dir}/m-bad"
  local m_bad_agent="${m_bad}/agent"
  local m_bad_runtime="${m_bad}/runtime"
  local m_bad_pjson="${m_bad_runtime}/lib/package.json"
  write_tlh_install_state "${m_bad_agent}" true
  write_tlh_pi_runtime "${m_bad_runtime}"
  write_tlh_runtime_marker "${m_bad_runtime}" migrated
  # Line 1 = '{' but line 2 is invalid/unexpected.
  printf '{\nNOT VALID JSON\n}\n' >"${m_bad_pjson}"
  : >"${stdout_file}"
  : >"${stderr_file}"
  PATH="${mfakebin}:${PATH}" bash uninstall.sh --agent-dir "${m_bad_agent}" --bin-dir "${case_dir}/bin-m-bad" >"${stdout_file}" 2>"${stderr_file}"
  assert_present "${m_bad_pjson}"

  # 	at 8c: foreign package-lock.json kept while TLH package.json removed 	at
  # Each file is evaluated independently.
  local m_split="${case_dir}/m-split"
  local m_split_agent="${m_split}/agent"
  local m_split_runtime="${m_split}/runtime"
  local m_split_pjson="${m_split_runtime}/lib/package.json"
  local m_split_lock="${m_split_runtime}/lib/package-lock.json"
  write_tlh_install_state "${m_split_agent}" true
  write_tlh_pi_runtime "${m_split_runtime}"
  write_tlh_runtime_marker "${m_split_runtime}" migrated
  # TLH-owned package.json (correct structure).
  printf '{\n  "name": "tlh-pi-runtime",\n  "version": "1.0.0"\n}\n' >"${m_split_pjson}"
  # Foreign package-lock.json (wrong name on line 2).
  printf '{\n  "name": "some-other-shared-runtime",\n  "lockfileVersion": 3\n}\n' >"${m_split_lock}"
  : >"${stdout_file}"
  : >"${stderr_file}"
  PATH="${mfakebin}:${PATH}" bash uninstall.sh --agent-dir "${m_split_agent}" --bin-dir "${case_dir}/bin-m-split" >"${stdout_file}" 2>"${stderr_file}"
  combine_output "${stdout_file}" "${stderr_file}" "${combined_file}"
  assert_absent "${m_split_pjson}"
  assert_present "${m_split_lock}"
}

run_uninstall_sibling_preservation_smoke() {
  log "Running uninstall.sh sibling-preservation regression smoke check..."
  local case_dir="${TMP_ROOT}/uninstall-sibling-preservation"
  local profile_root="${case_dir}/profile"
  local agent_dir="${profile_root}/agent"
  local bin_dir="${case_dir}/bin"
  local stdout_file="${case_dir}/stdout.log"
  local stderr_file="${case_dir}/stderr.log"
  local combined_file="${case_dir}/combined.log"
  local status=0
  assert_safe_uninstall_smoke_paths "${agent_dir}" "${bin_dir}"
  mkdir -p "${agent_dir}/tlh" "${bin_dir}"
  cat >"${agent_dir}/tlh/install-state.json" <<'EOF_SIBLING_UNINSTALL_STATE'
{
  "schemaVersion": 1,
  "repo": "diegopetrucci/the-last-harness",
  "piInstalledByTlh": false
}
EOF_SIBLING_UNINSTALL_STATE
  # Sibling file under profile root — must survive uninstall (regression guard).
  printf 'sibling file — must survive uninstall\n' >"${profile_root}/sibling_keep.txt"
  write_managed_wrapper "${bin_dir}/tlh"

  set +e
  cat uninstall.sh | bash -s -- --agent-dir "${agent_dir}" --bin-dir "${bin_dir}" >"${stdout_file}" 2>"${stderr_file}"
  status=$?
  set -e
  combine_output "${stdout_file}" "${stderr_file}" "${combined_file}"

  if [[ "${status}" -ne 0 ]]; then
    cat "${combined_file}" >&2
    fail "uninstall sibling-preservation smoke exited with non-zero status: ${status}"
  fi
  assert_absent "${bin_dir}/tlh"
  assert_absent "${agent_dir}"
  # Regression assertion: sibling and non-empty parent must survive.
  assert_present "${profile_root}/sibling_keep.txt"
  assert_present "${profile_root}"
}

run_uninstall_marker_authoritative_smoke() {
  log "Running uninstall.sh marker-authoritative removal smoke check..."
  # Regression (tlht-bfkx): a valid-marker runtime must be removed even when
  # piInstalledByTlh=false and --force-include-pi is NOT passed.  The ownership
  # marker is the authoritative signal; install-state is non-gating for the
  # marked private-runtime path.
  local case_dir="${TMP_ROOT}/uninstall-marker-authoritative"
  local profile_root="${case_dir}/profile"
  local agent_dir="${profile_root}/agent"
  local runtime_dir="${profile_root}/runtime"
  local bin_dir="${case_dir}/bin"
  local wrapper_path
  local stdout_file="${case_dir}/stdout.log"
  local stderr_file="${case_dir}/stderr.log"
  local combined_file="${case_dir}/combined.log"
  local status=0
  assert_safe_uninstall_smoke_paths "${agent_dir}" "${bin_dir}"
  mkdir -p "${bin_dir}"
  # piInstalledByTlh=false: install-state does NOT authorize removal.
  write_tlh_install_state "${agent_dir}" false
  # Valid-marker runtime: seed bin/pi, lib/node_modules, and the ownership marker.
  write_tlh_pi_runtime "${runtime_dir}"
  write_tlh_runtime_marker "${runtime_dir}" created
  wrapper_path="$(cd "${bin_dir}" >/dev/null 2>&1 && pwd -P)/tlh"
  write_managed_wrapper "${wrapper_path}"

  # ── dry-run: plan must show private runtime removal (no --force-include-pi) ────
  bash uninstall.sh --dry-run --agent-dir "${agent_dir}" --bin-dir "${bin_dir}" >"${stdout_file}" 2>"${stderr_file}"
  combine_output "${stdout_file}" "${stderr_file}" "${combined_file}"
  assert_contains "${combined_file}" "would remove private runtime: rm -rf ${runtime_dir}"
  assert_not_contains "${combined_file}" "would skip pi/runtime removal"
  # dry-run must not actually remove the runtime
  assert_present "${runtime_dir}"

  # ── real run: runtime, agent dir, and wrapper are removed ───────────────────
  : >"${stdout_file}"
  : >"${stderr_file}"
  set +e
  bash uninstall.sh --agent-dir "${agent_dir}" --bin-dir "${bin_dir}" >"${stdout_file}" 2>"${stderr_file}"
  status=$?
  set -e
  combine_output "${stdout_file}" "${stderr_file}" "${combined_file}"
  if [[ "${status}" -ne 0 ]]; then
    cat "${combined_file}" >&2
    fail "marker-authoritative uninstall smoke exited with non-zero status: ${status}"
  fi
  assert_absent "${runtime_dir}"
  assert_absent "${agent_dir}"
  assert_absent "${wrapper_path}"
  assert_absent "${profile_root}"
}

run_uninstall_malformed_marker_json_smoke() {
  log "Running uninstall.sh malformed-marker-JSON ownership-marker adversarial smoke check..."
  local case_dir="${TMP_ROOT}/uninstall-malformed-marker"
  local stdout_file="${case_dir}/stdout.log"
  local stderr_file="${case_dir}/stderr.log"
  local combined_file="${case_dir}/combined.log"
  mkdir -p "${case_dir}"

  # Each sub-case seeds a valid agent-dir (install-state piInstalledByTlh=true) and a
  # TLH pi runtime layout, then writes an adversarial or symlinked marker file.
  # Invariant: any marker that is not the installer's exact JSON shape → SKIP.

  # ── Case 1: truncated JSON (packageName and other fields absent) ─────────────
  local truncated_agent="${case_dir}/truncated/agent"
  local truncated_runtime="${case_dir}/truncated/runtime"
  local truncated_bin="${case_dir}/bin-truncated"
  write_tlh_install_state "${truncated_agent}" true
  write_tlh_pi_runtime "${truncated_runtime}"
  printf '{"schemaVersion":1,' >"${truncated_runtime}/.tlh-runtime-owned"

  bash uninstall.sh --dry-run --agent-dir "${truncated_agent}" --bin-dir "${truncated_bin}" >"${stdout_file}" 2>"${stderr_file}"
  combine_output "${stdout_file}" "${stderr_file}" "${combined_file}"
  assert_contains "${combined_file}" "would skip pi/runtime removal"
  assert_not_contains "${combined_file}" "would remove private runtime: rm -rf ${truncated_runtime}"

  # ── Case 2: garbage (not JSON) ───────────────────────────────────────────────
  local garbage_agent="${case_dir}/garbage/agent"
  local garbage_runtime="${case_dir}/garbage/runtime"
  local garbage_bin="${case_dir}/bin-garbage"
  write_tlh_install_state "${garbage_agent}" true
  write_tlh_pi_runtime "${garbage_runtime}"
  printf '!!NOT_JSON_AT_ALL!!' >"${garbage_runtime}/.tlh-runtime-owned"

  : >"${stdout_file}"; : >"${stderr_file}"
  bash uninstall.sh --dry-run --agent-dir "${garbage_agent}" --bin-dir "${garbage_bin}" >"${stdout_file}" 2>"${stderr_file}"
  combine_output "${stdout_file}" "${stderr_file}" "${combined_file}"
  assert_contains "${combined_file}" "would skip pi/runtime removal"
  assert_not_contains "${combined_file}" "would remove private runtime: rm -rf ${garbage_runtime}"

  # ── Case 3: trailing comma inside origin value ("created," ≠ "created") ──────
  local trailcomma_origin_agent="${case_dir}/trailing-comma-origin/agent"
  local trailcomma_origin_runtime="${case_dir}/trailing-comma-origin/runtime"
  local trailcomma_origin_bin="${case_dir}/bin-trailing-comma-origin"
  local trailcomma_origin_real
  write_tlh_install_state "${trailcomma_origin_agent}" true
  write_tlh_pi_runtime "${trailcomma_origin_runtime}"
  trailcomma_origin_real="$(cd "${trailcomma_origin_runtime}" >/dev/null 2>&1 && pwd -P)"
  printf '{"schemaVersion":1,"packageName":"@earendil-works/pi-coding-agent","runtimeAbsPath":"%s","origin":"created,"}' \
    "${trailcomma_origin_real}" >"${trailcomma_origin_runtime}/.tlh-runtime-owned"

  : >"${stdout_file}"; : >"${stderr_file}"
  bash uninstall.sh --dry-run --agent-dir "${trailcomma_origin_agent}" --bin-dir "${trailcomma_origin_bin}" >"${stdout_file}" 2>"${stderr_file}"
  combine_output "${stdout_file}" "${stderr_file}" "${combined_file}"
  assert_contains "${combined_file}" "would skip pi/runtime removal"
  assert_not_contains "${combined_file}" "would remove private runtime: rm -rf ${trailcomma_origin_runtime}"

  # ── Case 4: CRLF embedded in runtimeAbsPath value (\r taints path comparison) ─
  # The \r inside the JSON string value causes sed to extract PATH\r ≠ actual PATH.
  local crlf_agent="${case_dir}/crlf/agent"
  local crlf_runtime="${case_dir}/crlf/runtime"
  local crlf_bin="${case_dir}/bin-crlf"
  local crlf_real
  write_tlh_install_state "${crlf_agent}" true
  write_tlh_pi_runtime "${crlf_runtime}"
  crlf_real="$(cd "${crlf_runtime}" >/dev/null 2>&1 && pwd -P)"
  printf '{"schemaVersion":1,"packageName":"@earendil-works/pi-coding-agent","runtimeAbsPath":"%s\r","origin":"created"}' \
    "${crlf_real}" >"${crlf_runtime}/.tlh-runtime-owned"

  : >"${stdout_file}"; : >"${stderr_file}"
  bash uninstall.sh --dry-run --agent-dir "${crlf_agent}" --bin-dir "${crlf_bin}" >"${stdout_file}" 2>"${stderr_file}"
  combine_output "${stdout_file}" "${stderr_file}" "${combined_file}"
  assert_contains "${combined_file}" "would skip pi/runtime removal"
  assert_not_contains "${combined_file}" "would remove private runtime: rm -rf ${crlf_runtime}"

  # ── Case 5: escaped quote in packageName (sed [^"]* stops early; wrong value) ─
  # The marker contains a literal backslash before the closing " of the packageName
  # value.  sed [^"]* captures the backslash and stops at ", extracting
  # @earendil-works/pi-coding-agent\ which ≠ the expected package name.
  local escquote_agent="${case_dir}/escaped-quote/agent"
  local escquote_runtime="${case_dir}/escaped-quote/runtime"
  local escquote_bin="${case_dir}/bin-escaped-quote"
  local escquote_real
  write_tlh_install_state "${escquote_agent}" true
  write_tlh_pi_runtime "${escquote_runtime}"
  escquote_real="$(cd "${escquote_runtime}" >/dev/null 2>&1 && pwd -P)"
  # In the heredoc body: \\ is a single backslash written to the file.
  # File content: ..."packageName":"@earendil-works/pi-coding-agent\",...
  # sed stops at the first " after the opening ", capturing the trailing \.
  cat >"${escquote_runtime}/.tlh-runtime-owned" <<EOF_ESCQUOTE
{"schemaVersion":1,"packageName":"@earendil-works/pi-coding-agent\\","runtimeAbsPath":"${escquote_real}","origin":"created"}
EOF_ESCQUOTE

  : >"${stdout_file}"; : >"${stderr_file}"
  bash uninstall.sh --dry-run --agent-dir "${escquote_agent}" --bin-dir "${escquote_bin}" >"${stdout_file}" 2>"${stderr_file}"
  combine_output "${stdout_file}" "${stderr_file}" "${combined_file}"
  assert_contains "${combined_file}" "would skip pi/runtime removal"
  assert_not_contains "${combined_file}" "would remove private runtime: rm -rf ${escquote_runtime}"

  # ── Case 6: nested object as packageName value (no string → empty extraction) ─
  # The sed pattern requires '"' immediately after ':'; a '{' causes no match,
  # leaving _mpkg empty → fails packageName check.
  local nested_agent="${case_dir}/nested-object/agent"
  local nested_runtime="${case_dir}/nested-object/runtime"
  local nested_bin="${case_dir}/bin-nested-object"
  local nested_real
  write_tlh_install_state "${nested_agent}" true
  write_tlh_pi_runtime "${nested_runtime}"
  nested_real="$(cd "${nested_runtime}" >/dev/null 2>&1 && pwd -P)"
  printf '{"schemaVersion":1,"packageName":{"real":"@earendil-works/pi-coding-agent"},"runtimeAbsPath":"%s","origin":"created"}' \
    "${nested_real}" >"${nested_runtime}/.tlh-runtime-owned"

  : >"${stdout_file}"; : >"${stderr_file}"
  bash uninstall.sh --dry-run --agent-dir "${nested_agent}" --bin-dir "${nested_bin}" >"${stdout_file}" 2>"${stderr_file}"
  combine_output "${stdout_file}" "${stderr_file}" "${combined_file}"
  assert_contains "${combined_file}" "would skip pi/runtime removal"
  assert_not_contains "${combined_file}" "would remove private runtime: rm -rf ${nested_runtime}"

  # ── Case 7: duplicate schemaVersion keys (last occurrence is wrong → SKIP) ───
  # sed uses greedy .* and picks the LAST match on the line; putting the wrong
  # schemaVersion last (=2) means _mver="2" ≠ "1" → fails schemaVersion check.
  local dupkey_agent="${case_dir}/duplicate-key/agent"
  local dupkey_runtime="${case_dir}/duplicate-key/runtime"
  local dupkey_bin="${case_dir}/bin-duplicate-key"
  local dupkey_real
  write_tlh_install_state "${dupkey_agent}" true
  write_tlh_pi_runtime "${dupkey_runtime}"
  dupkey_real="$(cd "${dupkey_runtime}" >/dev/null 2>&1 && pwd -P)"
  printf '{"schemaVersion":1,"packageName":"@earendil-works/pi-coding-agent","runtimeAbsPath":"%s","origin":"created","schemaVersion":2}' \
    "${dupkey_real}" >"${dupkey_runtime}/.tlh-runtime-owned"

  : >"${stdout_file}"; : >"${stderr_file}"
  bash uninstall.sh --dry-run --agent-dir "${dupkey_agent}" --bin-dir "${dupkey_bin}" >"${stdout_file}" 2>"${stderr_file}"
  combine_output "${stdout_file}" "${stderr_file}" "${combined_file}"
  assert_contains "${combined_file}" "would skip pi/runtime removal"
  assert_not_contains "${combined_file}" "would remove private runtime: rm -rf ${dupkey_runtime}"

  # ── Case 8: symlinked RUNTIME_DIR → "is a symlink; cannot verify TLH ownership" ─
  local symlinkrt_agent="${case_dir}/symlinked-runtime-dir/agent"
  local symlinkrt_real_runtime="${case_dir}/symlinked-runtime-dir/real-runtime"
  local symlinkrt_runtime="${case_dir}/symlinked-runtime-dir/runtime"
  local symlinkrt_bin="${case_dir}/bin-symlinked-runtime-dir"
  write_tlh_install_state "${symlinkrt_agent}" true
  write_tlh_pi_runtime "${symlinkrt_real_runtime}"
  write_tlh_runtime_marker "${symlinkrt_real_runtime}" created
  ln -s "${symlinkrt_real_runtime}" "${symlinkrt_runtime}"

  : >"${stdout_file}"; : >"${stderr_file}"
  bash uninstall.sh --dry-run --agent-dir "${symlinkrt_agent}" --bin-dir "${symlinkrt_bin}" >"${stdout_file}" 2>"${stderr_file}"
  combine_output "${stdout_file}" "${stderr_file}" "${combined_file}"
  assert_contains "${combined_file}" "would skip pi/runtime removal"
  assert_contains "${combined_file}" "${symlinkrt_runtime} is a symlink; cannot verify TLH ownership"
  assert_not_contains "${combined_file}" "would remove private runtime: rm -rf ${symlinkrt_runtime}"

  # ── Case 9: symlinked marker file → "ownership marker ... is a symlink" ────────
  local symlinkm_agent="${case_dir}/symlinked-marker/agent"
  local symlinkm_runtime="${case_dir}/symlinked-marker/runtime"
  local symlinkm_bin="${case_dir}/bin-symlinked-marker"
  local symlinkm_marker="${symlinkm_runtime}/.tlh-runtime-owned"
  local symlinkm_marker_target="${case_dir}/symlinked-marker/real-marker-content"
  local symlinkm_real
  write_tlh_install_state "${symlinkm_agent}" true
  write_tlh_pi_runtime "${symlinkm_runtime}"
  symlinkm_real="$(cd "${symlinkm_runtime}" >/dev/null 2>&1 && pwd -P)"
  printf '{"schemaVersion":1,"packageName":"@earendil-works/pi-coding-agent","runtimeAbsPath":"%s","origin":"created"}' \
    "${symlinkm_real}" >"${symlinkm_marker_target}"
  ln -s "${symlinkm_marker_target}" "${symlinkm_marker}"

  : >"${stdout_file}"; : >"${stderr_file}"
  bash uninstall.sh --dry-run --agent-dir "${symlinkm_agent}" --bin-dir "${symlinkm_bin}" >"${stdout_file}" 2>"${stderr_file}"
  combine_output "${stdout_file}" "${stderr_file}" "${combined_file}"
  assert_contains "${combined_file}" "would skip pi/runtime removal"
  assert_contains "${combined_file}" "ownership marker ${symlinkm_marker} is a symlink; cannot verify TLH ownership"
  assert_not_contains "${combined_file}" "would remove private runtime: rm -rf ${symlinkm_runtime}"

  # ── Case 10: grammar-only-malformed marker (trailing comma after last field) → SKIP ──
  local grammaronly_agent="${case_dir}/grammar-only/agent"
  local grammaronly_runtime="${case_dir}/grammar-only/runtime"
  local grammaronly_bin="${case_dir}/bin-grammar-only"
  local grammaronly_real
  write_tlh_install_state "${grammaronly_agent}" true
  write_tlh_pi_runtime "${grammaronly_runtime}"
  grammaronly_real="$(cd "${grammaronly_runtime}" >/dev/null 2>&1 && pwd -P)"
  printf '{"schemaVersion":1,"packageName":"@earendil-works/pi-coding-agent","runtimeAbsPath":"%s","origin":"created",}' \
    "${grammaronly_real}" >"${grammaronly_runtime}/.tlh-runtime-owned"

  : >"${stdout_file}"; : >"${stderr_file}"
  bash uninstall.sh --dry-run --agent-dir "${grammaronly_agent}" --bin-dir "${grammaronly_bin}" >"${stdout_file}" 2>"${stderr_file}"
  combine_output "${stdout_file}" "${stderr_file}" "${combined_file}"
  assert_contains "${combined_file}" "would skip pi/runtime removal"
  assert_contains "${combined_file}" "ownership marker is not valid TLH marker JSON"
  assert_not_contains "${combined_file}" "would remove private runtime: rm -rf ${grammaronly_runtime}"
}

run_uninstall_install_state_parser_smoke() {
  log "Running uninstall.sh install-state parser CRLF/trailing-comma/whitespace smoke check..."
  local case_dir="${TMP_ROOT}/uninstall-install-state-parser"
  local stdout_file="${case_dir}/stdout.log"
  local stderr_file="${case_dir}/stderr.log"
  local combined_file="${case_dir}/combined.log"
  local home_dir="${case_dir}/home"
  mkdir -p "${case_dir}" "${home_dir}"

  # The read_pi_installed_by_tlh function greps the file directly and tolerates
  # CRLF line endings (patterns stop at true/false, so a trailing CR is irrelevant),
  # trailing commas (grep pattern matches 'false'/'true' regardless of suffix),
  # and extra whitespace ([[:space:]]* around ':').  These cases prove each
  # variant is correctly parsed despite the malformation.

  # ── CRLF: piInstalledByTlh=false with CRLF line endings → read as false ───────
  local crlf_false_agent="${case_dir}/crlf-false/agent"
  local crlf_false_bin="${case_dir}/bin-crlf-false"
  mkdir -p "${crlf_false_agent}/tlh"
  printf '{\r\n  "schemaVersion": 1,\r\n  "piInstalledByTlh": false\r\n}\r\n' >"${crlf_false_agent}/tlh/install-state.json"

  bash uninstall.sh --dry-run --agent-dir "${crlf_false_agent}" --bin-dir "${crlf_false_bin}" >"${stdout_file}" 2>"${stderr_file}"
  combine_output "${stdout_file}" "${stderr_file}" "${combined_file}"
  assert_contains "${combined_file}" "would skip pi/runtime removal"
  assert_contains "${combined_file}" "install-state: piInstalledByTlh=false"

  # ── Field followed by comma: "piInstalledByTlh": false, (valid JSON with a following field) ─
  local trailcomma_false_agent="${case_dir}/trailing-comma-false/agent"
  local trailcomma_false_bin="${case_dir}/bin-trailing-comma-false"
  mkdir -p "${trailcomma_false_agent}/tlh"
  cat >"${trailcomma_false_agent}/tlh/install-state.json" <<'EOF_TC_FALSE'
{
  "schemaVersion": 1,
  "piInstalledByTlh": false,
  "extra": "field"
}
EOF_TC_FALSE

  : >"${stdout_file}"; : >"${stderr_file}"
  bash uninstall.sh --dry-run --agent-dir "${trailcomma_false_agent}" --bin-dir "${trailcomma_false_bin}" >"${stdout_file}" 2>"${stderr_file}"
  combine_output "${stdout_file}" "${stderr_file}" "${combined_file}"
  assert_contains "${combined_file}" "would skip pi/runtime removal"
  assert_contains "${combined_file}" "install-state: piInstalledByTlh=false"

  # ── Whitespace: extra spaces around : → read as false ────────────────────────
  local ws_false_agent="${case_dir}/whitespace-false/agent"
  local ws_false_bin="${case_dir}/bin-whitespace-false"
  mkdir -p "${ws_false_agent}/tlh"
  cat >"${ws_false_agent}/tlh/install-state.json" <<'EOF_WS_FALSE'
{
  "schemaVersion": 1,
  "piInstalledByTlh"  :  false
}
EOF_WS_FALSE

  : >"${stdout_file}"; : >"${stderr_file}"
  bash uninstall.sh --dry-run --agent-dir "${ws_false_agent}" --bin-dir "${ws_false_bin}" >"${stdout_file}" 2>"${stderr_file}"
  combine_output "${stdout_file}" "${stderr_file}" "${combined_file}"
  assert_contains "${combined_file}" "would skip pi/runtime removal"
  assert_contains "${combined_file}" "install-state: piInstalledByTlh=false"

  # ── CRLF: piInstalledByTlh=true with CRLF → read as true (no private runtime → no-op skip) ─
  # Uses a scrubbed HOME so ~/.local/bin/pi from the host system does not interfere.
  local crlf_true_agent="${case_dir}/crlf-true/agent"
  local crlf_true_bin="${case_dir}/bin-crlf-true"
  mkdir -p "${crlf_true_agent}/tlh"
  printf '{\r\n  "schemaVersion": 1,\r\n  "piInstalledByTlh": true\r\n}\r\n' >"${crlf_true_agent}/tlh/install-state.json"

  : >"${stdout_file}"; : >"${stderr_file}"
  HOME="${home_dir}" bash uninstall.sh --dry-run --agent-dir "${crlf_true_agent}" --bin-dir "${crlf_true_bin}" >"${stdout_file}" 2>"${stderr_file}"
  combine_output "${stdout_file}" "${stderr_file}" "${combined_file}"
  # piInstalledByTlh parsed as true → REMOVE_PI=true; no private runtime present
  # → falls through to "no pi installation found" skip (not the false/absent path).
  assert_contains "${combined_file}" "would skip pi/runtime removal"
  assert_contains "${combined_file}" "no pi installation found"
  assert_not_contains "${combined_file}" "piInstalledByTlh=false"
  assert_not_contains "${combined_file}" "piInstalledByTlh field missing"

  # ── Field followed by comma: piInstalledByTlh=true, → read as true ─────────────
  local trailcomma_true_agent="${case_dir}/trailing-comma-true/agent"
  local trailcomma_true_bin="${case_dir}/bin-trailing-comma-true"
  mkdir -p "${trailcomma_true_agent}/tlh"
  cat >"${trailcomma_true_agent}/tlh/install-state.json" <<'EOF_TC_TRUE'
{
  "schemaVersion": 1,
  "piInstalledByTlh": true,
  "extra": "field"
}
EOF_TC_TRUE

  : >"${stdout_file}"; : >"${stderr_file}"
  HOME="${home_dir}" bash uninstall.sh --dry-run --agent-dir "${trailcomma_true_agent}" --bin-dir "${trailcomma_true_bin}" >"${stdout_file}" 2>"${stderr_file}"
  combine_output "${stdout_file}" "${stderr_file}" "${combined_file}"
  assert_contains "${combined_file}" "would skip pi/runtime removal"
  assert_contains "${combined_file}" "no pi installation found"
  assert_not_contains "${combined_file}" "piInstalledByTlh=false"
  assert_not_contains "${combined_file}" "piInstalledByTlh field missing"

  # ── Whitespace: piInstalledByTlh  :  true → read as true ─────────────────────
  local ws_true_agent="${case_dir}/whitespace-true/agent"
  local ws_true_bin="${case_dir}/bin-whitespace-true"
  mkdir -p "${ws_true_agent}/tlh"
  cat >"${ws_true_agent}/tlh/install-state.json" <<'EOF_WS_TRUE'
{
  "schemaVersion": 1,
  "piInstalledByTlh"  :  true
}
EOF_WS_TRUE

  : >"${stdout_file}"; : >"${stderr_file}"
  HOME="${home_dir}" bash uninstall.sh --dry-run --agent-dir "${ws_true_agent}" --bin-dir "${ws_true_bin}" >"${stdout_file}" 2>"${stderr_file}"
  combine_output "${stdout_file}" "${stderr_file}" "${combined_file}"
  assert_contains "${combined_file}" "would skip pi/runtime removal"
  assert_contains "${combined_file}" "no pi installation found"
  assert_not_contains "${combined_file}" "piInstalledByTlh=false"
  assert_not_contains "${combined_file}" "piInstalledByTlh field missing"
}

run_uninstall_special_char_paths_smoke() {
  log "Running uninstall.sh special-character paths smoke check..."
  local case_dir="${TMP_ROOT}/uninstall-special-char-paths"
  local stdout_file="${case_dir}/stdout.log"
  local stderr_file="${case_dir}/stderr.log"
  local combined_file="${case_dir}/combined.log"
  local status=0
  local sq dol bt
  sq="'"   # single quote
  dol='$'  # dollar sign
  bt='`'   # backtick
  mkdir -p "${case_dir}"

  # ── Dry-run: spaces in --agent-dir ──────────────────────────────────────
  local space_agent="${case_dir}/my agent dir/agent"
  local space_bin="${case_dir}/bin-space"
  assert_safe_uninstall_smoke_paths "${space_agent}" "${space_bin}"
  write_tlh_install_state "${space_agent}" false

  bash uninstall.sh --dry-run --agent-dir "${space_agent}" --bin-dir "${space_bin}" >"${stdout_file}" 2>"${stderr_file}"
  combine_output "${stdout_file}" "${stderr_file}" "${combined_file}"
  assert_contains "${combined_file}" "would run: rm -rf ${space_agent}"

  # ── Dry-run: single quote in --agent-dir ────────────────────────────────
  local sq_agent="${case_dir}/agent${sq}s dir/agent"
  local sq_bin="${case_dir}/bin-sq"
  assert_safe_uninstall_smoke_paths "${sq_agent}" "${sq_bin}"
  write_tlh_install_state "${sq_agent}" false

  : >"${stdout_file}"; : >"${stderr_file}"
  bash uninstall.sh --dry-run --agent-dir "${sq_agent}" --bin-dir "${sq_bin}" >"${stdout_file}" 2>"${stderr_file}"
  combine_output "${stdout_file}" "${stderr_file}" "${combined_file}"
  assert_contains "${combined_file}" "would run: rm -rf ${sq_agent}"

  # ── Dry-run: dollar sign in --agent-dir ─────────────────────────────────
  local dol_agent="${case_dir}/agent${dol}cost/agent"
  local dol_bin="${case_dir}/bin-dol"
  assert_safe_uninstall_smoke_paths "${dol_agent}" "${dol_bin}"
  write_tlh_install_state "${dol_agent}" false

  : >"${stdout_file}"; : >"${stderr_file}"
  bash uninstall.sh --dry-run --agent-dir "${dol_agent}" --bin-dir "${dol_bin}" >"${stdout_file}" 2>"${stderr_file}"
  combine_output "${stdout_file}" "${stderr_file}" "${combined_file}"
  assert_contains "${combined_file}" "would run: rm -rf ${dol_agent}"

  # ── Dry-run: backtick in --agent-dir ────────────────────────────────────
  local bt_agent="${case_dir}/agent${bt}tick/agent"
  local bt_bin="${case_dir}/bin-bt"
  assert_safe_uninstall_smoke_paths "${bt_agent}" "${bt_bin}"
  write_tlh_install_state "${bt_agent}" false

  : >"${stdout_file}"; : >"${stderr_file}"
  bash uninstall.sh --dry-run --agent-dir "${bt_agent}" --bin-dir "${bt_bin}" >"${stdout_file}" 2>"${stderr_file}"
  combine_output "${stdout_file}" "${stderr_file}" "${combined_file}"
  assert_contains "${combined_file}" "would run: rm -rf ${bt_agent}"

  # ── Dry-run: spaces in --bin-dir with managed wrapper ───────────────────
  # BIN_DIR is resolved via realpath_for_compare in uninstall.sh, so resolve
  # the canonical path before asserting on the printed WRAPPER_PATH.
  local space_bindir_agent="${case_dir}/space-bindir agent/agent"
  local space_bin_dir="${case_dir}/my bin dir"
  assert_safe_uninstall_smoke_paths "${space_bindir_agent}" "${space_bin_dir}"
  write_tlh_install_state "${space_bindir_agent}" false
  mkdir -p "${space_bin_dir}"
  local space_bin_dir_real
  space_bin_dir_real="$(cd "${space_bin_dir}" >/dev/null 2>&1 && pwd -P)"
  local space_bindir_wrapper="${space_bin_dir_real}/tlh"
  write_managed_wrapper "${space_bindir_wrapper}"

  : >"${stdout_file}"; : >"${stderr_file}"
  bash uninstall.sh --dry-run --agent-dir "${space_bindir_agent}" --bin-dir "${space_bin_dir}" >"${stdout_file}" 2>"${stderr_file}"
  combine_output "${stdout_file}" "${stderr_file}" "${combined_file}"
  assert_contains "${combined_file}" "would run: rm -f ${space_bindir_wrapper}"
  assert_contains "${combined_file}" "would run: rm -rf ${space_bindir_agent}"

  # ── Dry-run: special chars in --wrapper-name are rejected by validator ─────
  # --wrapper-name is restricted to [A-Za-z0-9._-]; spaces, quotes, $, and
  # backticks must produce a clear validation error (not a word-split crash).
  local wn_agent="${case_dir}/wn-agent/agent"
  local wn_bin="${case_dir}/bin-wn"
  write_tlh_install_state "${wn_agent}" false
  local wn_status=0
  set +e
  bash uninstall.sh --dry-run --agent-dir "${wn_agent}" --bin-dir "${wn_bin}" --wrapper-name "bad name" >"${stdout_file}" 2>"${stderr_file}"
  wn_status=$?
  set -e
  combine_output "${stdout_file}" "${stderr_file}" "${combined_file}"
  if [[ "${wn_status}" -eq 0 ]]; then
    cat "${combined_file}" >&2
    fail "--wrapper-name with space unexpectedly succeeded"
  fi
  assert_contains "${combined_file}" "--wrapper-name must be a simple command name"

  : >"${stdout_file}"; : >"${stderr_file}"
  wn_status=0
  set +e
  bash uninstall.sh --dry-run --agent-dir "${wn_agent}" --bin-dir "${wn_bin}" --wrapper-name "bad${dol}name" >"${stdout_file}" 2>"${stderr_file}"
  wn_status=$?
  set -e
  combine_output "${stdout_file}" "${stderr_file}" "${combined_file}"
  if [[ "${wn_status}" -eq 0 ]]; then
    cat "${combined_file}" >&2
    fail "--wrapper-name with dollar sign unexpectedly succeeded"
  fi
  assert_contains "${combined_file}" "--wrapper-name must be a simple command name"

  : >"${stdout_file}"; : >"${stderr_file}"
  wn_status=0
  set +e
  bash uninstall.sh --dry-run --agent-dir "${wn_agent}" --bin-dir "${wn_bin}" --wrapper-name "bad${bt}name" >"${stdout_file}" 2>"${stderr_file}"
  wn_status=$?
  set -e
  combine_output "${stdout_file}" "${stderr_file}" "${combined_file}"
  if [[ "${wn_status}" -eq 0 ]]; then
    cat "${combined_file}" >&2
    fail "--wrapper-name with backtick unexpectedly succeeded"
  fi
  assert_contains "${combined_file}" "--wrapper-name must be a simple command name"

  : >"${stdout_file}"; : >"${stderr_file}"
  wn_status=0
  set +e
  bash uninstall.sh --dry-run --agent-dir "${wn_agent}" --bin-dir "${wn_bin}" --wrapper-name "bad${sq}name" >"${stdout_file}" 2>"${stderr_file}"
  wn_status=$?
  set -e
  combine_output "${stdout_file}" "${stderr_file}" "${combined_file}"
  if [[ "${wn_status}" -eq 0 ]]; then
    cat "${combined_file}" >&2
    fail "--wrapper-name with single quote unexpectedly succeeded"
  fi
  assert_contains "${combined_file}" "--wrapper-name must be a simple command name"

  # ── Non-dry-run: space+single-quote agent dir; sibling and parent preserved
  # Validates AGENT_DIR-only recursion (gnosis hggnmq): uninstall.sh must
  # rm -rf only AGENT_DIR and attempt rmdir PROFILE_ROOT, leaving sibling
  # content under PROFILE_ROOT untouched.
  local real_profile="${case_dir}/profile${dol}data"
  local real_agent="${real_profile}/agent${sq}s dir"
  local real_bin="${case_dir}/bin-real"
  local sibling_file="${real_profile}/sibling keep.txt"
  local sibling_subdir="${real_profile}/sibling dir"
  assert_safe_uninstall_smoke_paths "${real_agent}" "${real_bin}"
  write_tlh_install_state "${real_agent}" false
  write_managed_wrapper "${real_bin}/tlh"
  # Seed sibling file and directory next to agent dir at PROFILE_ROOT level.
  printf 'sibling — must survive special-char uninstall\n' >"${sibling_file}"
  mkdir -p "${sibling_subdir}"
  printf 'sibling dir content — must survive\n' >"${sibling_subdir}/content.txt"

  : >"${stdout_file}"; : >"${stderr_file}"
  set +e
  bash uninstall.sh --agent-dir "${real_agent}" --bin-dir "${real_bin}" >"${stdout_file}" 2>"${stderr_file}"
  status=$?
  set -e
  combine_output "${stdout_file}" "${stderr_file}" "${combined_file}"

  if [[ "${status}" -ne 0 ]]; then
    cat "${combined_file}" >&2
    fail "special-char paths non-dry-run smoke exited with non-zero status: ${status}"
  fi

  # Agent dir must be removed.
  assert_absent "${real_agent}"

  # Siblings at PROFILE_ROOT level must be preserved (AGENT_DIR-only recursion).
  assert_present "${sibling_file}"
  assert_present "${sibling_subdir}/content.txt"
  assert_present "${real_profile}"
}

run_uninstall_install_lock_smoke() {
  log "Running uninstall.sh install-lock smoke check..."
  local case_dir="${TMP_ROOT}/uninstall-install-lock"
  local stdout_file="${case_dir}/stdout.log"
  local stderr_file="${case_dir}/stderr.log"
  local combined_file="${case_dir}/combined.log"
  mkdir -p "${case_dir}"

  # ── Case 1: origin=created with leftover .tlh-runtime-install.lock ────────
  # The tripwire must tolerate the lock dir and still plan rm -rf (not skip).
  local created_dir="${case_dir}/created"
  local created_agent="${created_dir}/agent"
  local created_runtime="${created_dir}/runtime"
  mkdir -p "${created_agent}/tlh"
  write_tlh_pi_runtime "${created_runtime}"
  write_tlh_runtime_marker "${created_runtime}" created
  # Seed a leftover install lock dir.
  mkdir -p "${created_runtime}/.tlh-runtime-install.lock"
  printf '{"pid":99999,"hostname":"test-host","startedAt":"2020-01-01T00:00:00.000Z"}' \
    >"${created_runtime}/.tlh-runtime-install.lock/owner.json"
  cat >"${created_agent}/tlh/install-state.json" <<'EOF_STATE'
{"schemaVersion":1,"repo":"diegopetrucci/the-last-harness","piInstalledByTlh":true}
EOF_STATE

  bash uninstall.sh --dry-run --agent-dir "${created_agent}" --bin-dir "${case_dir}/bin-created" \
    >"${stdout_file}" 2>"${stderr_file}"
  combine_output "${stdout_file}" "${stderr_file}" "${combined_file}"
  # Must still plan removal, not skip (lock is tolerated by tripwire).
  assert_contains "${combined_file}" "would remove private runtime: rm -rf ${created_runtime}"
  assert_not_contains "${combined_file}" "would skip pi/runtime removal"

  # Real run: runtime (including lock) must be removed entirely.
  : >"${stdout_file}"
  : >"${stderr_file}"
  bash uninstall.sh --agent-dir "${created_agent}" --bin-dir "${case_dir}/bin-created" \
    >"${stdout_file}" 2>"${stderr_file}"
  assert_absent "${created_runtime}"

  # ── Case 2: origin=migrated with leftover .tlh-runtime-install.lock ───────
  # The lock must be removed surgically alongside TLH manifest files.
  local migrated_dir="${case_dir}/migrated"
  local migrated_agent="${migrated_dir}/agent"
  local migrated_runtime="${migrated_dir}/runtime"
  mkdir -p "${migrated_agent}/tlh"
  write_tlh_pi_runtime "${migrated_runtime}"
  write_tlh_runtime_marker "${migrated_runtime}" migrated
  mkdir -p "${migrated_runtime}/.tlh-runtime-install.lock"
  printf '{"pid":99999,"hostname":"test-host","startedAt":"2020-01-01T00:00:00.000Z"}' \
    >"${migrated_runtime}/.tlh-runtime-install.lock/owner.json"
  cat >"${migrated_agent}/tlh/install-state.json" <<'EOF_STATE'
{"schemaVersion":1,"repo":"diegopetrucci/the-last-harness","piInstalledByTlh":true}
EOF_STATE

  : >"${stdout_file}"
  : >"${stderr_file}"
  bash uninstall.sh --dry-run --agent-dir "${migrated_agent}" --bin-dir "${case_dir}/bin-migrated" \
    >"${stdout_file}" 2>"${stderr_file}"
  combine_output "${stdout_file}" "${stderr_file}" "${combined_file}"
  # Must plan surgical removal and mention the lock.
  assert_contains "${combined_file}" "would remove migrated TLH pi from shared runtime"
  assert_contains "${combined_file}" ".tlh-runtime-install.lock"
  assert_not_contains "${combined_file}" "would remove private runtime: rm -rf ${migrated_runtime}"
}

run_uninstall_install_lock_reclaim_smoke() {
  log "Running uninstall.sh install-lock reclaim-dir smoke check..."
  local case_dir="${TMP_ROOT}/uninstall-install-lock-reclaim"
  local stdout_file="${case_dir}/stdout.log"
  local stderr_file="${case_dir}/stderr.log"
  local combined_file="${case_dir}/combined.log"
  mkdir -p "${case_dir}"

  # ── Case 1: origin=created with leftover reclaim mutex dir ────────────────
  # The tripwire must tolerate the reclaim dir and still plan rm -rf (not skip).
  local created_dir="${case_dir}/created"
  local created_agent="${created_dir}/agent"
  local created_runtime="${created_dir}/runtime"
  mkdir -p "${created_agent}/tlh"
  write_tlh_pi_runtime "${created_runtime}"
  write_tlh_runtime_marker "${created_runtime}" created
  # Seed a leftover install lock dir AND its reclaim mutex.
  mkdir -p "${created_runtime}/.tlh-runtime-install.lock"
  printf '{"pid":99999,"hostname":"test-host","startedAt":"2020-01-01T00:00:00.000Z","token":"t1"}' \
    >"${created_runtime}/.tlh-runtime-install.lock/owner.json"
  mkdir -p "${created_runtime}/.tlh-runtime-install.lock.reclaim"
  cat >"${created_agent}/tlh/install-state.json" <<'EOF_STATE'
{"schemaVersion":1,"repo":"diegopetrucci/the-last-harness","piInstalledByTlh":true}
EOF_STATE

  bash uninstall.sh --dry-run --agent-dir "${created_agent}" --bin-dir "${case_dir}/bin-created" \
    >"${stdout_file}" 2>"${stderr_file}"
  combine_output "${stdout_file}" "${stderr_file}" "${combined_file}"
  # Must still plan removal (lock and reclaim dir are tolerated by tripwire).
  assert_contains "${combined_file}" "would remove private runtime: rm -rf ${created_runtime}"
  assert_not_contains "${combined_file}" "would skip pi/runtime removal"

  # Real run: runtime (including lock and reclaim dir) must be removed entirely.
  : >"${stdout_file}"
  : >"${stderr_file}"
  bash uninstall.sh --agent-dir "${created_agent}" --bin-dir "${case_dir}/bin-created" \
    >"${stdout_file}" 2>"${stderr_file}"
  assert_absent "${created_runtime}"

  # ── Case 2: origin=migrated with leftover reclaim mutex dir ───────────────
  # The reclaim dir must be removed surgically alongside the lock and manifest files.
  local migrated_dir="${case_dir}/migrated"
  local migrated_agent="${migrated_dir}/agent"
  local migrated_runtime="${migrated_dir}/runtime"
  mkdir -p "${migrated_agent}/tlh"
  write_tlh_pi_runtime "${migrated_runtime}"
  write_tlh_runtime_marker "${migrated_runtime}" migrated
  mkdir -p "${migrated_runtime}/.tlh-runtime-install.lock"
  printf '{"pid":99999,"hostname":"test-host","startedAt":"2020-01-01T00:00:00.000Z","token":"t1"}' \
    >"${migrated_runtime}/.tlh-runtime-install.lock/owner.json"
  mkdir -p "${migrated_runtime}/.tlh-runtime-install.lock.reclaim"
  cat >"${migrated_agent}/tlh/install-state.json" <<'EOF_STATE'
{"schemaVersion":1,"repo":"diegopetrucci/the-last-harness","piInstalledByTlh":true}
EOF_STATE

  : >"${stdout_file}"
  : >"${stderr_file}"
  bash uninstall.sh --dry-run --agent-dir "${migrated_agent}" --bin-dir "${case_dir}/bin-migrated" \
    >"${stdout_file}" 2>"${stderr_file}"
  combine_output "${stdout_file}" "${stderr_file}" "${combined_file}"
  # Must plan surgical removal and mention both lock and reclaim dir.
  assert_contains "${combined_file}" "would remove migrated TLH pi from shared runtime"
  assert_contains "${combined_file}" ".tlh-runtime-install.lock"
  assert_contains "${combined_file}" ".tlh-runtime-install.lock.reclaim"
  assert_not_contains "${combined_file}" "would remove private runtime: rm -rf ${migrated_runtime}"
}

run_uninstall_symlinked_runtime_child_smoke() {
  log "Running uninstall.sh symlinked-runtime-child smoke check..."
  local case_dir="${TMP_ROOT}/uninstall-symlinked-runtime-child"
  local stdout_file="${case_dir}/stdout.log"
  local stderr_file="${case_dir}/stderr.log"
  local combined_file="${case_dir}/combined.log"
  mkdir -p "${case_dir}"

  # ── Case 1: migrated layout — lib is a symlink to a real directory ─────────
  # The marker is valid but ${RUNTIME_DIR}/lib is a symlink.  TLH must refuse
  # removal and leave the symlink target's files untouched.
  local migrated_agent="${case_dir}/migrated/agent"
  local migrated_runtime="${case_dir}/migrated/runtime"
  local migrated_lib_target="${case_dir}/migrated/real-lib"
  mkdir -p "${migrated_agent}/tlh"
  # Create the real lib directory outside the runtime prefix.
  mkdir -p "${migrated_lib_target}/node_modules/@earendil-works/pi-coding-agent"
  printf 'sentinel-file\n' >"${migrated_lib_target}/sentinel.txt"
  # Build a runtime prefix where lib → migrated_lib_target (symlink).
  mkdir -p "${migrated_runtime}/bin"
  printf '#!/bin/sh\n' >"${migrated_runtime}/bin/pi"
  chmod +x "${migrated_runtime}/bin/pi"
  ln -s "${migrated_lib_target}" "${migrated_runtime}/lib"
  write_tlh_runtime_marker "${migrated_runtime}" migrated
  cat >"${migrated_agent}/tlh/install-state.json" <<'EOF_STATE_MIGRATED'
{"schemaVersion":1,"repo":"diegopetrucci/the-last-harness","piInstalledByTlh":true}
EOF_STATE_MIGRATED

  bash uninstall.sh --dry-run --agent-dir "${migrated_agent}" \
    --bin-dir "${case_dir}/bin-migrated" >"${stdout_file}" 2>"${stderr_file}"
  combine_output "${stdout_file}" "${stderr_file}" "${combined_file}"
  assert_contains "${combined_file}" "would skip pi/runtime removal"
  assert_contains "${combined_file}" "symlinked runtime child"
  assert_not_contains "${combined_file}" "would remove migrated TLH pi"
  assert_not_contains "${combined_file}" "would remove private runtime"
  # Symlink target contents must be untouched.
  assert_present "${migrated_lib_target}/sentinel.txt"

  # ── Case 2: created layout — lib is a symlink (dangling) ──────────────────
  # The marker is valid with origin=created, but ${RUNTIME_DIR}/lib is a
  # dangling symlink.  TLH must refuse rm -rf and leave the target path alone.
  local created_agent="${case_dir}/created/agent"
  local created_runtime="${case_dir}/created/runtime"
  local created_lib_target="${case_dir}/created/vanished-lib"
  mkdir -p "${created_agent}/tlh"
  mkdir -p "${created_runtime}/bin"
  printf '#!/bin/sh\n' >"${created_runtime}/bin/pi"
  chmod +x "${created_runtime}/bin/pi"
  # Create lib as a symlink to a path that does not exist (dangling).
  ln -s "${created_lib_target}" "${created_runtime}/lib"
  write_tlh_runtime_marker "${created_runtime}" created
  cat >"${created_agent}/tlh/install-state.json" <<'EOF_STATE_CREATED'
{"schemaVersion":1,"repo":"diegopetrucci/the-last-harness","piInstalledByTlh":true}
EOF_STATE_CREATED

  : >"${stdout_file}"
  : >"${stderr_file}"
  bash uninstall.sh --dry-run --agent-dir "${created_agent}" \
    --bin-dir "${case_dir}/bin-created" >"${stdout_file}" 2>"${stderr_file}"
  combine_output "${stdout_file}" "${stderr_file}" "${combined_file}"
  assert_contains "${combined_file}" "would skip pi/runtime removal"
  assert_contains "${combined_file}" "symlinked runtime child"
  assert_not_contains "${combined_file}" "would remove private runtime: rm -rf ${created_runtime}"
  # The dangling symlink target path must still not exist.
  assert_absent "${created_lib_target}"
}

run_uninstall_layout_missing_leftovers_smoke() {
  log "Running uninstall.sh layout-missing leftover-path hint smoke check..."
  # Valid marker but pi layout missing (interrupted earlier uninstall): the skip
  # message must name each existing TLH-owned leftover; nothing may be removed.
  local case_dir="${TMP_ROOT}/uninstall-layout-missing-leftovers"
  local profile_root="${case_dir}/profile"
  local agent_dir="${profile_root}/agent"
  local runtime_dir="${profile_root}/runtime"
  local bin_dir="${case_dir}/bin"
  local before_file="${case_dir}/before.txt"
  local after_file="${case_dir}/after.txt"
  local stdout_file="${case_dir}/stdout.log"
  local stderr_file="${case_dir}/stderr.log"
  local combined_file="${case_dir}/combined.log"
  local status=0
  assert_safe_uninstall_smoke_paths "${agent_dir}" "${bin_dir}"
  mkdir -p "${bin_dir}" "${runtime_dir}/lib" \
    "${runtime_dir}/.tlh-runtime-install.lock" "${runtime_dir}/.tlh-runtime-install.lock.reclaim"
  write_tlh_install_state "${agent_dir}" true
  write_tlh_runtime_marker "${runtime_dir}" migrated
  # TLH-shaped package.json (owned) and a foreign package-lock.json (not owned).
  printf '{\n  "name": "tlh-pi-runtime",\n  "private": true\n}\n' >"${runtime_dir}/lib/package.json"
  printf '{\n  "name": "someone-else"\n}\n' >"${runtime_dir}/lib/package-lock.json"

  (cd "${runtime_dir}" && find . | LC_ALL=C sort) >"${before_file}"
  set +e
  bash uninstall.sh --agent-dir "${agent_dir}" --bin-dir "${bin_dir}" >"${stdout_file}" 2>"${stderr_file}"
  status=$?
  set -e
  combine_output "${stdout_file}" "${stderr_file}" "${combined_file}"
  if [[ "${status}" -ne 0 ]]; then
    cat "${combined_file}" >&2
    fail "layout-missing leftovers uninstall smoke exited with non-zero status: ${status}"
  fi
  assert_contains "${combined_file}" "pi layout is missing"
  assert_contains "${combined_file}" "${runtime_dir}/.tlh-runtime-owned"
  assert_contains "${combined_file}" "${runtime_dir}/lib/package.json"
  assert_contains "${combined_file}" "${runtime_dir}/.tlh-runtime-install.lock,"
  assert_contains "${combined_file}" "${runtime_dir}/.tlh-runtime-install.lock.reclaim."
  assert_not_contains "${combined_file}" "${runtime_dir}/lib/package-lock.json"
  # Whole-prefix hint is preserved.
  assert_contains "${combined_file}" "If this is TLH's private runtime"
  # No runtime deletion: the tree is byte-for-byte the same listing.
  (cd "${runtime_dir}" && find . | LC_ALL=C sort) >"${after_file}"
  diff -u "${before_file}" "${after_file}" >&2 || fail "layout-missing skip changed the runtime tree"
}
