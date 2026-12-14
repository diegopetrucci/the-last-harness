#!/usr/bin/env node
// Generated from scripts/tlh-wrapper.mts by scripts/runtime-typescript.mjs; edit the source, not this file.
import { chmodSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync, } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { assertNotInNormalPiConfig, assignOptionValue, renderShellWords, shellQuote, } from "./lib/tlh-install-utils.mjs";
const DEFAULT_MARKER = "Managed by The Last Harness installer";
function usage() {
    return `Usage: tlh-wrapper.mjs [options]

Render or dry-run the managed tlh wrapper command.

Options:
  --agent-dir DIR      Isolated Pi agent dir
  --bin-dir DIR        Wrapper install dir
  --wrapper-name NAME  Wrapper command name
  --package-root DIR   Installed The Last Harness package checkout
  --pi-cmd PATH        Absolute path to the pi binary to pin (optional)
  --dry-run            Print intended changes without writing
  --force              Allow overwriting an unmanaged existing wrapper
  --quiet              Suppress non-essential output
  -h, --help           Show this help
`;
}
function parseArgs(argv) {
    const args = {
        agentDir: undefined,
        binDir: undefined,
        wrapperName: undefined,
        packageRoot: undefined,
        piCmd: undefined,
        dryRun: false,
        force: false,
        quiet: false,
        help: false,
    };
    for (let index = 0; index < argv.length; index += 1) {
        const arg = argv[index];
        if (arg === "-h" || arg === "--help") {
            args.help = true;
            continue;
        }
        if (arg === "--dry-run") {
            args.dryRun = true;
            continue;
        }
        if (arg === "--force") {
            args.force = true;
            continue;
        }
        if (arg === "--quiet") {
            args.quiet = true;
            continue;
        }
        const agentDirIndex = assignOptionValue(args, "agentDir", argv, index, "--agent-dir");
        if (agentDirIndex !== undefined) {
            index = agentDirIndex;
            continue;
        }
        const binDirIndex = assignOptionValue(args, "binDir", argv, index, "--bin-dir");
        if (binDirIndex !== undefined) {
            index = binDirIndex;
            continue;
        }
        const wrapperNameIndex = assignOptionValue(args, "wrapperName", argv, index, "--wrapper-name");
        if (wrapperNameIndex !== undefined) {
            index = wrapperNameIndex;
            continue;
        }
        const packageRootIndex = assignOptionValue(args, "packageRoot", argv, index, "--package-root");
        if (packageRootIndex !== undefined) {
            index = packageRootIndex;
            continue;
        }
        const piCmdIndex = assignOptionValue(args, "piCmd", argv, index, "--pi-cmd");
        if (piCmdIndex !== undefined) {
            index = piCmdIndex;
            continue;
        }
        throw new Error(`Unknown option: ${arg}`);
    }
    return args;
}
function validateArgs(args) {
    for (const [key, flag] of [
        ["agentDir", "--agent-dir"],
        ["binDir", "--bin-dir"],
        ["wrapperName", "--wrapper-name"],
    ]) {
        if (!args[key])
            throw new Error(`${flag} is required`);
    }
    if (args.packageRoot === undefined)
        throw new Error("--package-root is required");
}
function log(args, message) {
    if (!args.quiet)
        console.log(message);
}
function warn(message) {
    console.error(`warning: ${message}`);
}
function normalizePiCmd(args) {
    if (!args.piCmd)
        return "";
    if (!args.piCmd.startsWith("/")) {
        warn(`--pi-cmd value is not an absolute path (${args.piCmd}); treating as no pin`);
        return "";
    }
    return args.piCmd;
}
function printCommand(commandArgs) {
    console.log(`+ ${renderShellWords(commandArgs)} `);
}
function wrapperPath(args) {
    return join(args.binDir, args.wrapperName);
}
function assertNotNormalPiPath(path, label) {
    assertNotInNormalPiConfig(path, `refusing to modify normal Pi config from The Last Harness wrapper command (${label}): ${path}`);
}
/** True when anything exists at path, including dangling symlinks (lstat, never follows). */
function entryExists(path) {
    try {
        lstatSync(path);
        return true;
    }
    catch {
        return false;
    }
}
/** Follows symlinks: a live link to a managed wrapper is managed; dangling/non-file entries are not. */
function wrapperIsManaged(path, marker = DEFAULT_MARKER) {
    try {
        // Never open FIFOs/devices (or symlinks to them): reading could block forever.
        if (!statSync(path).isFile())
            return false;
        const line = readFileSync(path, "utf8").split(/\r?\n/)[2] || "";
        return line === `# ${marker}`;
    }
    catch {
        return false;
    }
}
function renderWrapper(args) {
    // Only absolute roots get a URL, so the checked path and the imported URL cannot
    // resolve against different directories; empty makes the bridge ineligible.
    const preloadUrl = args.packageRoot !== "" && isAbsolute(args.packageRoot)
        ? pathToFileURL(join(args.packageRoot, "scripts/tlh-program-resume-preload.mjs")).href
        : "";
    const lines = [
        "#!/usr/bin/env bash",
        "set -euo pipefail",
        `# ${DEFAULT_MARKER}`,
        // Take the terminal's OSC 7577 program-resume token out of the environment
        // before anything else runs, so no child (pi or node helpers/subcommands)
        // can claim or report a resume command that bypasses this wrapper; see
        // GitHub issue #931. The value is kept in a shell-local stash that is made
        // non-exported (a caller may have exported that name; plain assignment would
        // keep the export attribute) and is handed to node only on the opt-in
        // bridge launch below. An inherited bridge marker is dropped too. Must stay
        // right after the line-3 marker and before any export, helper or exec.
        // xtrace must never print the token: pause it around the assignment.
        "tlh_xtrace_was_on=0; if [[ $- == *x* ]]; then tlh_xtrace_was_on=1; fi",
        "{ set +x; } 2>/dev/null",
        'tlh_osc7577_stash="${OSC7577_TOKEN-}"',
        'if [[ "${tlh_xtrace_was_on}" == "1" ]]; then set -x; fi',
        "unset -v OSC7577_TOKEN",
        "export -n tlh_osc7577_stash",
        "unset -v TLH_PROGRAM_RESUME_ACTIVE",
        `default_agent_dir=${shellQuote(args.agentDir)}`,
        `default_tlh_package_root=${shellQuote(args.packageRoot)}`,
        `default_bin_dir=${shellQuote(args.binDir)}`,
        `default_wrapper_name=${shellQuote(args.wrapperName)}`,
        `default_pi_cmd=${shellQuote(args.piCmd ?? "")}`,
        'tlh_original_path="${PATH:-}"',
        'tlh_managed_bin="${default_agent_dir}/bin"',
        'tlh_wrapper_cwd_physical="$(pwd -P)"',
        // tlh_clean_abs_path returns its normalized path in the global
        // tlh_abs_result instead of via stdout/$(): pure string work does not
        // need a command-substitution fork, and this runs once per PATH entry
        // on every launch.
        'tlh_abs_result=""',
        "tlh_clean_abs_path() {",
        '  local tlh_path="$1"',
        "  local tlh_part",
        "  local tlh_old_ifs",
        "  local tlh_result",
        "  local tlh_clean_count=0",
        "  local tlh_index",
        "  local -a tlh_parts=()",
        "  local -a tlh_clean_parts=()",
        '  if [[ "${tlh_path}" != /* ]]; then',
        '    tlh_path="${tlh_wrapper_cwd_physical}/${tlh_path}"',
        "  fi",
        '  tlh_old_ifs="${IFS}"',
        '  IFS="/"',
        '  read -r -a tlh_parts <<< "${tlh_path}"',
        '  IFS="${tlh_old_ifs}"',
        // bash 3.2-safe empty-array guard: ${arr[@]+"${arr[@]}"} avoids 'set -u'
        // "unbound variable" when the array is empty; "${arr[@]}" alone crashes on bash 3.2.
        '  for tlh_part in ${tlh_parts[@]+"${tlh_parts[@]}"}; do',
        '    if [[ -z "${tlh_part}" || "${tlh_part}" == "." ]]; then',
        "      continue",
        "    fi",
        '    if [[ "${tlh_part}" == ".." ]]; then',
        "      if ((tlh_clean_count > 0)); then",
        "        tlh_clean_count=$((tlh_clean_count - 1))",
        '        unset "tlh_clean_parts[${tlh_clean_count}]"',
        "      fi",
        "      continue",
        "    fi",
        '    tlh_clean_parts[${tlh_clean_count}]="${tlh_part}"',
        "    tlh_clean_count=$((tlh_clean_count + 1))",
        "  done",
        "  if ((tlh_clean_count == 0)); then",
        '    tlh_abs_result="/"',
        "    return",
        "  fi",
        '  tlh_result=""',
        "  tlh_index=0",
        "  while ((tlh_index < tlh_clean_count)); do",
        '    tlh_result="${tlh_result}/${tlh_clean_parts[${tlh_index}]}"',
        "    tlh_index=$((tlh_index + 1))",
        "  done",
        '  tlh_abs_result="${tlh_result}"',
        "}",
        // tlh_realpath_dir is only ever invoked inside $(...), which already
        // provides a subshell; the previous inner (...) double-forked. Dropping
        // it keeps cwd mutation contained in the command-substitution subshell
        // while halving the realpath fork cost per PATH entry.
        "tlh_realpath_dir() {",
        '  local tlh_path="$1"',
        '  cd -P -- "${tlh_path}" >/dev/null 2>&1 && pwd -P',
        "}",
        'tlh_clean_abs_path "${tlh_managed_bin}"',
        'tlh_managed_bin_abs="${tlh_abs_result}"',
        'tlh_managed_bin_real=""',
        'if tlh_managed_bin_real="$(tlh_realpath_dir "${tlh_managed_bin}")"; then',
        "  :",
        "else",
        '  tlh_managed_bin_real=""',
        "fi",
        'tlh_clean_abs_path "${tlh_wrapper_cwd_physical}"',
        'tlh_wrapper_cwd_abs="${tlh_abs_result}"',
        'tlh_wrapper_cwd_real="${tlh_wrapper_cwd_physical}"',
        "tlh_path_entry_should_drop() {",
        '  local tlh_path_entry="$1"',
        "  local tlh_entry_abs",
        "  local tlh_entry_real",
        '  if [[ -z "${tlh_path_entry}" ]]; then',
        "    return 0",
        "  fi",
        '  tlh_clean_abs_path "${tlh_path_entry}"',
        '  tlh_entry_abs="${tlh_abs_result}"',
        '  if [[ "${tlh_entry_abs}" == "${tlh_wrapper_cwd_abs}" || "${tlh_entry_abs}" == "${tlh_managed_bin_abs}" ]]; then',
        "    return 0",
        "  fi",
        '  if tlh_entry_real="$(tlh_realpath_dir "${tlh_path_entry}")"; then',
        '    if [[ "${tlh_entry_real}" == "${tlh_wrapper_cwd_real}" ]]; then',
        "      return 0",
        "    fi",
        '    if [[ -n "${tlh_managed_bin_real}" && "${tlh_entry_real}" == "${tlh_managed_bin_real}" ]]; then',
        "      return 0",
        "    fi",
        "  fi",
        "  return 1",
        "}",
        'tlh_sanitized_path=""',
        'tlh_path_prefix=""',
        'tlh_remaining_path="${tlh_original_path}:"',
        'while [[ -n "${tlh_remaining_path}" ]]; do',
        '  tlh_path_entry="${tlh_remaining_path%%:*}"',
        '  tlh_remaining_path="${tlh_remaining_path#*:}"',
        '  if tlh_path_entry_should_drop "${tlh_path_entry}"; then',
        "    continue",
        "  fi",
        '  tlh_sanitized_path="${tlh_sanitized_path}${tlh_path_prefix}${tlh_path_entry}"',
        '  tlh_path_prefix=":"',
        "done",
        'tlh_managed_helper_path="${tlh_managed_bin}${tlh_sanitized_path:+:${tlh_sanitized_path}}"',
        'tlh_node_cmd=""',
        "tlh_resolve_node() {",
        '  if [[ -n "${tlh_node_cmd}" ]]; then',
        "    return",
        "  fi",
        '  tlh_node_cmd="$(PATH="${tlh_sanitized_path}" type -P node || true)"',
        '  if [[ -z "${tlh_node_cmd}" ]]; then',
        "    printf 'error: node command not found on PATH.\\n' >&2",
        "    exit 1",
        "  fi",
        '  if [[ "${tlh_node_cmd}" != /* ]]; then',
        '    tlh_node_dir="${tlh_node_cmd%/*}"',
        '    if [[ "${tlh_node_dir}" == "${tlh_node_cmd}" ]]; then',
        '      tlh_node_dir="."',
        "    fi",
        '    tlh_node_base="${tlh_node_cmd##*/}"',
        '    if ! tlh_node_dir="$(cd "${tlh_node_dir}" >/dev/null 2>&1 && pwd -P)"; then',
        "      printf 'error: could not resolve node command path.\\n' >&2",
        "      exit 1",
        "    fi",
        '    tlh_node_cmd="${tlh_node_dir}/${tlh_node_base}"',
        "  fi",
        "}",
        "tlh_js_import_target_path() {",
        '  local tlh_script_path="$1"',
        '  local tlh_import_spec="$2"',
        '  local tlh_script_dir="${tlh_script_path%/*}"',
        '  if [[ "${tlh_script_dir}" == "${tlh_script_path}" ]]; then',
        '    tlh_script_dir="."',
        "  fi",
        '  tlh_clean_abs_path "${tlh_script_dir}/${tlh_import_spec}"',
        "  printf '%s\\n' \"${tlh_abs_result}\"",
        "}",
        "tlh_js_relative_imports_exist() {",
        '  local tlh_script_path="$1"',
        "  local tlh_import_line",
        '  local tlh_import_spec=""',
        "  local tlh_import_target",
        "  local tlh_current_script",
        "  local tlh_checked_script",
        "  local tlh_pending_script",
        "  local tlh_already_checked",
        "  local tlh_already_pending",
        "  local tlh_double_quote='\"'",
        '  local tlh_single_quote="\'"',
        "  local tlh_pending_index=0",
        "  local tlh_pending_count=1",
        "  local -a tlh_pending_scripts=()",
        "  local -a tlh_checked_scripts=()",
        '  tlh_clean_abs_path "${tlh_script_path}"',
        '  tlh_script_path="${tlh_abs_result}"',
        '  [[ -f "${tlh_script_path}" ]] || return 1',
        '  tlh_pending_scripts[0]="${tlh_script_path}"',
        "  while ((tlh_pending_index < tlh_pending_count)); do",
        '    tlh_current_script="${tlh_pending_scripts[${tlh_pending_index}]}"',
        "    tlh_pending_index=$((tlh_pending_index + 1))",
        "    tlh_already_checked=0",
        // bash 3.2-safe empty-array guard (see comment near tlh_parts loop above)
        '    for tlh_checked_script in ${tlh_checked_scripts[@]+"${tlh_checked_scripts[@]}"}; do',
        '      if [[ "${tlh_checked_script}" == "${tlh_current_script}" ]]; then',
        "        tlh_already_checked=1",
        "        break",
        "      fi",
        "    done",
        '    if [[ "${tlh_already_checked}" == "1" ]]; then',
        "      continue",
        "    fi",
        '    tlh_checked_scripts[${#tlh_checked_scripts[@]}]="${tlh_current_script}"',
        '    [[ -f "${tlh_current_script}" ]] || return 1',
        '    while IFS= read -r tlh_import_line || [[ -n "${tlh_import_line}" ]]; do',
        '      tlh_import_spec=""',
        '      if [[ "${tlh_import_line}" == *"from ${tlh_double_quote}"* ]]; then',
        '        tlh_import_spec="${tlh_import_line#*from ${tlh_double_quote}}"',
        '        tlh_import_spec="${tlh_import_spec%%${tlh_double_quote}*}"',
        '      elif [[ "${tlh_import_line}" == *"from ${tlh_single_quote}"* ]]; then',
        '        tlh_import_spec="${tlh_import_line#*from ${tlh_single_quote}}"',
        '        tlh_import_spec="${tlh_import_spec%%${tlh_single_quote}*}"',
        '      elif [[ "${tlh_import_line}" == *"import ${tlh_double_quote}"* ]]; then',
        '        tlh_import_spec="${tlh_import_line#*import ${tlh_double_quote}}"',
        '        tlh_import_spec="${tlh_import_spec%%${tlh_double_quote}*}"',
        '      elif [[ "${tlh_import_line}" == *"import ${tlh_single_quote}"* ]]; then',
        '        tlh_import_spec="${tlh_import_line#*import ${tlh_single_quote}}"',
        '        tlh_import_spec="${tlh_import_spec%%${tlh_single_quote}*}"',
        "      fi",
        '      if [[ -z "${tlh_import_spec}" || ("${tlh_import_spec}" != ./* && "${tlh_import_spec}" != ../*) ]]; then',
        "        continue",
        "      fi",
        '      tlh_import_target="$(tlh_js_import_target_path "${tlh_current_script}" "${tlh_import_spec}")"',
        '      [[ -f "${tlh_import_target}" ]] || return 1',
        "      tlh_already_pending=0",
        // bash 3.2-safe empty-array guard (see comment near tlh_parts loop above)
        '      for tlh_pending_script in ${tlh_pending_scripts[@]+"${tlh_pending_scripts[@]}"}; do',
        '        if [[ "${tlh_pending_script}" == "${tlh_import_target}" ]]; then',
        "          tlh_already_pending=1",
        "          break",
        "        fi",
        "      done",
        '      if [[ "${tlh_already_pending}" != "1" ]]; then',
        '        tlh_pending_scripts[${tlh_pending_count}]="${tlh_import_target}"',
        "        tlh_pending_count=$((tlh_pending_count + 1))",
        "      fi",
        '    done < "${tlh_current_script}"',
        "  done",
        "  return 0",
        "}",
        "tlh_package_script_is_usable() {",
        '  local tlh_script_path="$1"',
        '  [[ -n "${default_tlh_package_root}" ]] || return 1',
        '  tlh_js_relative_imports_exist "${tlh_script_path}"',
        "}",
        "tlh_package_update_script_is_usable() {",
        '  tlh_package_script_is_usable "${default_tlh_package_root}/scripts/tlh-update.mjs"',
        "}",
        "tlh_package_defaults_are_usable() {",
        '  local tlh_defaults_script="${default_tlh_package_root}/scripts/tlh-defaults.mjs"',
        '  local tlh_default_extensions="${default_tlh_package_root}/config/default-extensions.json"',
        '  [[ -f "${tlh_default_extensions}" ]] || return 1',
        '  tlh_package_script_is_usable "${tlh_defaults_script}"',
        "}",
        "tlh_package_tickets_script_is_usable() {",
        '  tlh_package_script_is_usable "${default_tlh_package_root}/scripts/tlh-tickets.mjs"',
        "}",
        "tlh_package_doctor_script_is_usable() {",
        '  tlh_package_script_is_usable "${default_tlh_package_root}/scripts/tlh-doctor.mjs"',
        "}",
        "tlh_package_sessions_script_is_usable() {",
        '  tlh_package_script_is_usable "${default_tlh_package_root}/scripts/tlh-sessions.mjs"',
        "}",
        "tlh_package_usage_script_is_usable() {",
        '  tlh_package_script_is_usable "${default_tlh_package_root}/scripts/tlh-usage.mjs"',
        "}",
        "tlh_package_version_script_is_usable() {",
        '  tlh_package_script_is_usable "${default_tlh_package_root}/scripts/tlh-version.mjs"',
        "}",
        "tlh_package_mcp_adapter_guard_is_usable() {",
        '  local tlh_guard_script="${default_tlh_package_root}/scripts/lib/mcp-adapter-cutover.mjs"',
        '  local tlh_default_extensions="${default_tlh_package_root}/config/default-extensions.json"',
        '  [[ -f "${tlh_guard_script}" && -f "${tlh_default_extensions}" ]] || return 1',
        '  tlh_package_script_is_usable "${tlh_guard_script}"',
        "}",
        'export PI_CODING_AGENT_DIR="${default_agent_dir}"',
        // Pre-disable upstream Pi's native OSC 7501 emitter (see GitHub issue #748;
        // available since Pi 1.1.0) so it cannot fight TLH's root-record reporter.
        'export PI_PROGRAM_STATUS="${PI_PROGRAM_STATUS:-0}"',
        // Herdr restore relaunches a pane by typing this wrapper name back into a
        // login shell; TLH_WRAPPER_NAME stays reserved for installer/update input.
        'export TLH_RUNTIME_WRAPPER_NAME="${default_wrapper_name}"',
        "",
        'if [[ "${1:-}" == "update" ]]; then',
        "  shift",
        '  tlh_update_script=""',
        "  if tlh_package_update_script_is_usable; then",
        '    tlh_update_script="${default_tlh_package_root}/scripts/tlh-update.mjs"',
        '  elif [[ -f "${default_agent_dir}/tlh/recover-update.mjs" ]]; then',
        '    tlh_update_script="${default_agent_dir}/tlh/recover-update.mjs"',
        "  fi",
        '  if [[ -z "${tlh_update_script}" ]]; then',
        "    printf 'error: tlh update support files are missing; re-run the installer to restore recovery support.\\n' >&2",
        "    exit 1",
        "  fi",
        "  tlh_resolve_node",
        // Route the private runtime pi to the update script only for --extensions.
        // Plain update invokes the installer which manages the runtime itself; it
        // does not call pi directly and does not need the pinned dir on PATH.
        '  tlh_update_pi_dir=""',
        '  for tlh_update_arg in "$@"; do',
        '    if [[ "${tlh_update_arg}" == "--extensions" ]]; then',
        '      if [[ -n "${default_pi_cmd}" ]]; then',
        '        tlh_update_pi_dir="${default_pi_cmd%/*}"',
        '        if [[ "${tlh_update_pi_dir}" == "${default_pi_cmd}" ]]; then tlh_update_pi_dir="."; fi',
        "      fi",
        "      break",
        "    fi",
        "  done",
        '  tlh_update_helper_path="${tlh_update_pi_dir:+${tlh_update_pi_dir}:}${tlh_sanitized_path}"',
        '  PATH="${tlh_update_helper_path}" exec "${tlh_node_cmd}" "${tlh_update_script}" --agent-dir "${default_agent_dir}" --bin-dir "${default_bin_dir}" --wrapper-name "${default_wrapper_name}" "$@"',
        "fi",
        "",
        'if [[ "${1:-}" == "defaults" ]]; then',
        "  shift",
        "  if ! tlh_package_defaults_are_usable; then",
        "    printf 'error: tlh defaults package support files are missing or corrupt; run `tlh update` to recover.\\n' >&2",
        "    exit 1",
        "  fi",
        "  tlh_resolve_node",
        '  PATH="${tlh_sanitized_path}" exec "${tlh_node_cmd}" "${default_tlh_package_root}/scripts/tlh-defaults.mjs" --settings "${default_agent_dir}/settings.json" --defaults "${default_tlh_package_root}/config/default-extensions.json" "$@"',
        "fi",
        "",
        'if [[ "${1:-}" == "tickets" ]]; then',
        "  shift",
        "  if ! tlh_package_tickets_script_is_usable; then",
        "    printf 'error: tlh tickets package support files are missing or corrupt; run `tlh update` to recover.\\n' >&2",
        "    exit 1",
        "  fi",
        "  tlh_resolve_node",
        '  PATH="${tlh_managed_helper_path}" exec "${tlh_node_cmd}" "${default_tlh_package_root}/scripts/tlh-tickets.mjs" --settings "${default_agent_dir}/settings.json" --agent-dir "${default_agent_dir}" --wrapper-name "${default_wrapper_name}" "$@"',
        "fi",
        "",
        'if [[ "${1:-}" == "doctor" ]]; then',
        "  shift",
        "  if ! tlh_package_doctor_script_is_usable; then",
        "    printf 'error: tlh doctor package support files are missing or corrupt; run `tlh update` to recover.\\n' >&2",
        "    exit 1",
        "  fi",
        "  tlh_resolve_node",
        '  PATH="${tlh_sanitized_path}" exec "${tlh_node_cmd}" "${default_tlh_package_root}/scripts/tlh-doctor.mjs" --agent-dir "${default_agent_dir}" --package-root "${default_tlh_package_root}" "$@"',
        "fi",
        "",
        'if [[ "${1:-}" == "sessions" ]]; then',
        "  shift",
        "  if ! tlh_package_sessions_script_is_usable; then",
        "    printf 'error: tlh sessions package support files are missing or corrupt; run `tlh update` to recover.\\n' >&2",
        "    exit 1",
        "  fi",
        "  tlh_resolve_node",
        '  PATH="${tlh_sanitized_path}" exec "${tlh_node_cmd}" "${default_tlh_package_root}/scripts/tlh-sessions.mjs" --agent-dir "${default_agent_dir}" "$@"',
        "fi",
        "",
        'if [[ "${1:-}" == "usage" ]]; then',
        "  shift",
        "  if ! tlh_package_usage_script_is_usable; then",
        "    printf 'error: tlh usage package support files are missing or corrupt; run `tlh update` to recover.\\n' >&2",
        "    exit 1",
        "  fi",
        "  tlh_resolve_node",
        '  PATH="${tlh_sanitized_path}" exec "${tlh_node_cmd}" "${default_tlh_package_root}/scripts/tlh-usage.mjs" --agent-dir "${default_agent_dir}" "$@"',
        "fi",
        "",
        'if [[ "${1:-}" == "version" ]]; then',
        "  shift",
        "  if ! tlh_package_version_script_is_usable; then",
        "    printf 'error: tlh version package support files are missing or corrupt; run `tlh update` to recover.\\n' >&2",
        "    exit 1",
        "  fi",
        "  tlh_resolve_node",
        // Advertise what this wrapper can dispatch through the reporter's
        // TLH_WRAPPER_CAPABILITIES contract: a helper older than this wrapper
        // ignores the variable, and a wrapper older than the helper sends nothing,
        // so mixed installs stay parseable either way (no new CLI argument). A
        // capability is advertised only when its own helper guard passes, so the
        // reporter never promises a dispatch this install cannot perform.
        '  tlh_version_capabilities=""',
        "  if tlh_package_usage_script_is_usable; then",
        '    tlh_version_capabilities="usage-json"',
        "  fi",
        '  TLH_WRAPPER_CAPABILITIES="${tlh_version_capabilities}" PATH="${tlh_sanitized_path}" exec "${tlh_node_cmd}" "${default_tlh_package_root}/scripts/tlh-version.mjs" --agent-dir "${default_agent_dir}" --package-root "${default_tlh_package_root}" --pi-cmd "${default_pi_cmd}" "$@"',
        "fi",
        "",
        // Pi >=1.7.0 honours `--agent-dir <dir>` (any position before `--`) by
        // overwriting PI_CODING_AGENT_DIR, which would escape the isolated profile.
        // Refuse it (and the `=` form, to be conservative) before guard and exec.
        'for tlh_agent_dir_arg in "$@"; do',
        '  case "${tlh_agent_dir_arg}" in',
        "    --) break ;;",
        "    --agent-dir|--agent-dir=*)",
        "      printf 'error: --agent-dir is not supported by the tlh wrapper; the profile is fixed at install time. Re-run the installer with --agent-dir to change it.\\n' >&2",
        "      exit 2",
        "      ;;",
        "  esac",
        "done",
        "",
        "tlh_mcp_adapter_guard_required=1",
        'case "${1:-}" in',
        // Keep `tlh --version` reaching Pi: tlh-gui parses its output as the Pi runtime
        // version, so it must print only the Pi version (use `tlh version` for TLH's).
        "  --version|-v|install|remove|uninstall|list|mcp) tlh_mcp_adapter_guard_required=0 ;;",
        "esac",
        'if [[ "${tlh_mcp_adapter_guard_required}" == "1" ]]; then',
        "  if ! tlh_package_mcp_adapter_guard_is_usable; then",
        "    printf 'error: tlh MCP adapter startup guard support files are missing or corrupt; run `tlh update` to recover.\\n' >&2",
        "    exit 1",
        "  fi",
        "  tlh_resolve_node",
        '  if ! PATH="${tlh_sanitized_path}" "${tlh_node_cmd}" "${default_tlh_package_root}/scripts/lib/mcp-adapter-cutover.mjs" --startup-guard --agent-dir "${default_agent_dir}" --defaults "${default_tlh_package_root}/config/default-extensions.json" --cwd "${tlh_wrapper_cwd_physical}"; then',
        "    exit 1",
        "  fi",
        "fi",
        "",
        // Validate the private pinned runtime and exec it.  No global PATH search:
        // default_pi_cmd is always the absolute private runtime binary.
        'if [[ -z "${default_pi_cmd}" ]]; then',
        "  printf 'error: private pi runtime path is not configured; run `tlh update`.\\n' >&2",
        "  exit 1",
        "fi",
        'if [[ ! -x "${default_pi_cmd}" ]]; then',
        "  printf 'error: private pi runtime not found at %s; run `tlh update`.\\n' \"${default_pi_cmd}\" >&2",
        "  exit 1",
        "fi",
        'tlh_pinned_dir="${default_pi_cmd%/*}"',
        'if [[ "${tlh_pinned_dir}" == "${default_pi_cmd}" ]]; then',
        '  tlh_pinned_dir="."',
        "fi",
        'export PATH="${tlh_managed_bin}:${tlh_pinned_dir}${tlh_sanitized_path:+:${tlh_sanitized_path}}"',
        // Set NODE_COMPILE_CACHE to a stable dir under the private runtime prefix so
        // Node's on-disk V8 code cache persists across launches.  The dir is already
        // listed in RUNTIME_OWNED_TOPLEVEL and the uninstall allow-list; Node creates
        // it automatically.  Scope: interactive pi exec path only.
        'export NODE_COMPILE_CACHE="${tlh_pinned_dir%/*}/node-compile-cache"',
        // OSC 7577 bridge (GitHub issue #934): only for a plain interactive
        // launch outside terminal multiplexers, with a usable preload and node.
        // Opt-in via TLH_PROGRAM_RESUME=1, but on by default (#958) in herdr-core
        // (Herdr.app) terminals, detected by HC_TERMINAL_ID: they need no trust
        // rule and their panes are kept. Rex stays opt-in (a rule is needed and
        // its process title swaps the Pi glyph). Any other value (0, true) is off.
        // Everything else execs exactly as before, with no token and no marker.
        // The ineligible-argument list comes from Pi 1.7.0: main.js dispatches
        // `auth`, install/remove/uninstall/update/list (package-manager-cli.js),
        // `config` and `mcp` on args[0]; args.js/main.js resolve help, version,
        // --list-models, --export, -p/--print and --mode to non-interactive or
        // informational runs. Subcommand words are matched in any position (false
        // negatives are fine); every argument is scanned (Pi options such as
        // --name consume a bare `--` as their value, so it is not a stop marker).
        "tlh_program_resume_eligible=0",
        'if [[ ("${TLH_PROGRAM_RESUME-}" == "1" || (-z "${TLH_PROGRAM_RESUME-}" && -n "${HC_TERMINAL_ID-}")) && "${tlh_osc7577_stash:+1}" == "1" && -z "${TMUX-}${STY-}${ZELLIJ-}${HERDR_ENV-}${HERDR_PANE_ID-}" && -t 0 && -t 1 ]]; then',
        "  tlh_program_resume_eligible=1",
        '  for tlh_resume_arg in "$@"; do',
        '    case "${tlh_resume_arg}" in',
        "      install|remove|uninstall|update|list|config|mcp|auth|-p|--print|--print=*|--mode|--mode=*|--export|--export=*|-h|--help|-v|--version|--list-models|--list-models=*)",
        "        tlh_program_resume_eligible=0",
        "        break",
        "        ;;",
        "    esac",
        "  done",
        "fi",
        'tlh_program_resume_name_pattern="^[A-Za-z0-9][A-Za-z0-9._-]*$"',
        'if [[ "${tlh_program_resume_eligible}" == "1" ]] && ! [[ "${default_wrapper_name}" =~ ${tlh_program_resume_name_pattern} ]]; then',
        "  tlh_program_resume_eligible=0",
        "fi",
        'tlh_program_resume_preload="${default_tlh_package_root}/scripts/tlh-program-resume-preload.mjs"',
        `tlh_program_resume_preload_url=${shellQuote(preloadUrl)}`,
        'if [[ "${tlh_program_resume_eligible}" == "1" ]] && ! [[ -n "${tlh_program_resume_preload_url}" && -r "${tlh_program_resume_preload}" && -r "${default_tlh_package_root}/scripts/lib/program-resume-frame.mjs" ]]; then',
        "  tlh_program_resume_eligible=0",
        "fi",
        'if [[ "${tlh_program_resume_eligible}" == "1" ]] && ! tlh_package_script_is_usable "${tlh_program_resume_preload}"; then',
        "  tlh_program_resume_eligible=0",
        "fi",
        'if [[ "${tlh_program_resume_eligible}" == "1" ]] && ! (tlh_resolve_node) >/dev/null 2>&1; then',
        "  tlh_program_resume_eligible=0",
        "fi",
        'if [[ "${tlh_program_resume_eligible}" == "1" ]]; then',
        "  tlh_resolve_node",
        "  export TLH_PROGRAM_RESUME_ACTIVE=1",
        "  { set +x; } 2>/dev/null",
        '  OSC7577_TOKEN="${tlh_osc7577_stash}" exec "${tlh_node_cmd}" --import "${tlh_program_resume_preload_url}" "${default_pi_cmd}" "$@"',
        "fi",
        'exec "${default_pi_cmd}" "$@"',
    ];
    return `${lines.join("\n")}\n`;
}
function dryRun(args, path) {
    if (entryExists(path) && !wrapperIsManaged(path) && !args.force) {
        warn(`would not overwrite unmanaged existing wrapper: ${path}`);
        return;
    }
    printCommand(["mkdir", "-p", args.binDir]);
    if (entryExists(path)) {
        log(args, `Would overwrite wrapper: ${path}`);
    }
    else {
        log(args, `Would create wrapper: ${path}`);
    }
}
function writeWrapper(args, path) {
    if (entryExists(path) && !wrapperIsManaged(path) && !args.force) {
        throw new Error(`${path} already exists and is not managed by this installer; use --force or --bin-dir`);
    }
    mkdirSync(args.binDir, { recursive: true });
    const tmpPath = `${path}.tmp.${process.pid}`;
    try {
        // Drop any pre-existing entry at the temp path (a symlink is removed, not followed),
        // then create exclusively so a racing symlink can never redirect the write.
        rmSync(tmpPath, { force: true });
        writeFileSync(tmpPath, renderWrapper(args), { encoding: "utf8", flag: "wx", mode: 0o755 });
        chmodSync(tmpPath, 0o755);
        renameSync(tmpPath, path);
    }
    catch (error) {
        rmSync(tmpPath, { force: true });
        throw error;
    }
}
function main() {
    const args = parseArgs(process.argv.slice(2));
    if (args.help) {
        process.stdout.write(usage());
        return;
    }
    validateArgs(args);
    args.piCmd = normalizePiCmd(args);
    const path = wrapperPath(args);
    assertNotNormalPiPath(args.agentDir, "agent dir");
    assertNotNormalPiPath(args.binDir, "wrapper install dir");
    assertNotNormalPiPath(path, "wrapper path");
    if (args.dryRun) {
        dryRun(args, path);
        return;
    }
    writeWrapper(args, path);
}
function isMainModule() {
    if (!process.argv[1])
        return false;
    try {
        const scriptPath = realpathSync.native(resolve(process.argv[1]));
        const modulePath = realpathSync.native(fileURLToPath(import.meta.url));
        return scriptPath === modulePath;
    }
    catch {
        return pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
    }
}
function errorMessage(error) {
    return error instanceof Error ? error.message : String(error);
}
if (isMainModule()) {
    try {
        main();
    }
    catch (error) {
        console.error(`error: ${errorMessage(error)}`);
        process.exitCode = 1;
    }
}
export { DEFAULT_MARKER, parseArgs, renderWrapper, usage, validateArgs, wrapperPath, writeWrapper };
