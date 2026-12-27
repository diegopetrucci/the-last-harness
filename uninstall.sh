#!/usr/bin/env bash
# uninstall.sh — Remove The Last Harness isolated profile and optional pi package.
# No support-file fetches; Node is used only to edit Herdr programs.json.
# See: https://github.com/diegopetrucci/the-last-harness
set -euo pipefail

# ── defaults ───────────────────────────────────────────────────────────────────

AGENT_DIR_INPUT="${HOME}/.the-last-harness/agent"
BIN_DIR_INPUT="${HOME}/.local/bin"
WRAPPER_NAME="tlh"
DRY_RUN=false
FORCE_INCLUDE_PI=false
KEEP_PI=false
QUIET=false
VERBOSE=false
PI_PACKAGE_NAME="@earendil-works/pi-coding-agent"
RUNTIME_MARKER_FILENAME=".tlh-runtime-owned"
TLH_WRAPPER_MARKER_LINE="# Managed by The Last Harness installer"

# ── output helpers ─────────────────────────────────────────────────────────────

# say: always print (ignores --quiet) — for essential output, plan, advisory.
say() {
  printf '%s\n' "$*"
}

# log: suppressed by --quiet — for progress/informational lines.
log() {
  if [[ "${QUIET}" != "true" ]]; then
    printf '%s\n' "$*"
  fi
}

warn() {
  printf 'warning: %s\n' "$*" >&2
}

die() {
  local message="$1"
  local code="${2:-1}"
  printf 'error: %s\n' "${message}" >&2
  exit "${code}"
}

# ── path helpers (mirrors install.sh / scripts/lib/tlh-install-paths.mjs) ──────

expand_path() {
  local path="$1"
  # literal '~/' in case arms is intentional; these arms detect and expand unexpanded tilde arguments
  # shellcheck disable=SC2088
  case "${path}" in
    '~')    printf '%s\n' "${HOME}" ;;
    '~/'*)  printf '%s/%s\n' "${HOME}" "${path#\~/}" ;;
    *)      printf '%s\n' "${path}" ;;
  esac
}

normalize_path() {
  local path="$1"
  local part remainder last_index
  local -a components=()

  path="$(expand_path "${path}")"
  if [[ "${path}" != /* ]]; then
    path="$(pwd -P)/${path}"
  fi

  remainder="${path#/}"
  while [[ -n "${remainder}" ]]; do
    if [[ "${remainder}" == */* ]]; then
      part="${remainder%%/*}"
      remainder="${remainder#*/}"
    else
      part="${remainder}"
      remainder=""
    fi
    case "${part}" in
      ''|.) ;;
      ..)
        if [[ "${#components[@]}" -gt 0 ]]; then
          last_index=$(( ${#components[@]} - 1 ))
          components=("${components[@]:0:${last_index}}")
        fi
        ;;
      *) components+=("${part}") ;;
    esac
  done

  if [[ "${#components[@]}" -eq 0 ]]; then
    printf '/\n'
  else
    local IFS='/'
    printf '/%s\n' "${components[*]}"
  fi
}

realpath_for_compare() {
  local path="$1"
  local normalized candidate parent base tail physical_prefix

  normalized="$(normalize_path "${path}")"
  candidate="${normalized}"
  tail=""

  while [[ "${candidate}" != "/" && ! -e "${candidate}" && ! -L "${candidate}" ]]; do
    base="${candidate##*/}"
    parent="${candidate%/*}"
    if [[ -z "${parent}" || "${parent}" == "${candidate}" ]]; then
      parent="/"
    fi
    if [[ -n "${tail}" ]]; then
      tail="${base}/${tail}"
    else
      tail="${base}"
    fi
    candidate="${parent}"
  done

  if [[ -d "${candidate}" ]]; then
    physical_prefix="$(cd "${candidate}" >/dev/null 2>&1 && pwd -P)" || physical_prefix="${candidate}"
  elif [[ "${candidate}" == "/" ]]; then
    physical_prefix="/"
  else
    base="${candidate##*/}"
    parent="${candidate%/*}"
    if [[ -z "${parent}" || "${parent}" == "${candidate}" ]]; then
      parent="/"
    fi
    parent="$(cd "${parent}" >/dev/null 2>&1 && pwd -P)" || parent="${candidate%/*}"
    if [[ "${parent}" == "/" ]]; then
      physical_prefix="/${base}"
    else
      physical_prefix="${parent}/${base}"
    fi
  fi

  if [[ -n "${tail}" ]]; then
    if [[ "${physical_prefix}" == "/" ]]; then
      printf '/%s\n' "${tail}"
    else
      printf '%s/%s\n' "${physical_prefix}" "${tail}"
    fi
  else
    printf '%s\n' "${physical_prefix}"
  fi
}

# Preserve the small set of existing platform root aliases. These are exact
# mappings, not a general symlink exemption (for example, /var -> /private/var
# on macOS).
symlinked_parent_component_is_allowed_root_alias() {
  local path="$1"
  local expected_target=""

  case "${path}" in
    /var) expected_target="/private/var" ;;
    /tmp) expected_target="/private/tmp" ;;
    /etc) expected_target="/private/etc" ;;
    *) return 1 ;;
  esac

  [[ "$(realpath_for_compare "${path}")" == "$(normalize_path "${expected_target}")" ]]
}

# A symlinked parent is safe to traverse when it is an alias on HOME's lexical
# path and its physical target is an ancestor of the canonical HOME. This does
# not allow arbitrary explicit --agent-dir aliases or symlinks introduced below
# HOME (for example, a symlinked profile directory).
symlinked_parent_component_is_allowed_home_ancestor_alias() {
  local path="$1"
  local home_path="$2"
  local home_compare="$3"
  local path_compare=""

  path_within_or_equal "${path}" "${home_path}" || return 1
  path_compare="$(realpath_for_compare "${path}")"
  path_within_or_equal "${path_compare}" "${home_compare}"
}

find_symlinked_existing_parent_component() {
  local path="$1"
  local home_path="$2"
  local home_compare="$3"
  local current remainder part parent_path

  path="$(normalize_path "${path}")"
  parent_path="$(dirname "${path}")"
  [[ "${parent_path}" == "/" ]] && return 1

  current="/"
  remainder="${parent_path#/}"

  while [[ -n "${remainder}" ]]; do
    if [[ "${remainder}" == */* ]]; then
      part="${remainder%%/*}"
      remainder="${remainder#*/}"
    else
      part="${remainder}"
      remainder=""
    fi

    if [[ "${current}" == "/" ]]; then
      current="/${part}"
    else
      current="${current}/${part}"
    fi

    if [[ -L "${current}" ]]; then
      if ! symlinked_parent_component_is_allowed_root_alias "${current}" \
        && ! symlinked_parent_component_is_allowed_home_ancestor_alias "${current}" "${home_path}" "${home_compare}"; then
        printf '%s\n' "${current}"
        return 0
      fi
    fi
    if [[ ! -e "${current}" ]]; then
      return 1
    fi
  done

  return 1
}

path_within_or_equal() {
  local root="$1" path="$2"
  [[ "${path}" == "${root}" || "${path}" == "${root}/"* ]]
}

# Compare existing filesystem identity with the builtin -ef instead of folding
# path case. This keeps .pi and .PI distinct on case-sensitive filesystems while
# recognizing aliases on case-insensitive filesystems, including a missing suffix
# after an existing root. -ef follows symlinks, so a symlink root matches only
# symlink components (its target is not newly protected). -ef misses links to the
# symlink root itself when it dangles, or when it is relative and hard-linked into
# another directory, so the links' own inode numbers are compared as well (ls -di;
# only the digits, since quoting of the file name varies).
path_within_existing_identity() {
  local root="$1"
  local path="$2"
  local current="/"
  local remainder part current_inode root_inode

  [[ -e "${root}" || -L "${root}" ]] || return 1

  path="$(normalize_path "${path}")"
  remainder="${path#/}"
  while [[ -n "${remainder}" ]]; do
    if [[ "${remainder}" == */* ]]; then
      part="${remainder%%/*}"
      remainder="${remainder#*/}"
    else
      part="${remainder}"
      remainder=""
    fi

    if [[ "${current}" == "/" ]]; then
      current="/${part}"
    else
      current="${current}/${part}"
    fi

    if [[ ! -e "${current}" && ! -L "${current}" ]]; then
      return 1
    fi
    if [[ ! -L "${root}" ]]; then
      if [[ "${current}" -ef "${root}" ]]; then
        return 0
      fi
    elif [[ -L "${current}" ]]; then
      if [[ "${current}" -ef "${root}" ]]; then
        return 0
      fi
      current_inode="$(ls -di "${current}" 2>/dev/null || true)"
      current_inode="${current_inode#"${current_inode%%[0-9]*}"}"
      current_inode="${current_inode%%[!0-9]*}"
      root_inode="$(ls -di "${root}" 2>/dev/null || true)"
      root_inode="${root_inode#"${root_inode%%[0-9]*}"}"
      root_inode="${root_inode%%[!0-9]*}"
      if [[ -n "${current_inode}" && "${current_inode}" == "${root_inode}" ]]; then
        return 0
      fi
    fi
  done

  return 1
}

# Returns 0 (true) if path is inside or equal to the normal Pi config root (~/.pi).
# Mirrors pathIsProtectedPiConfig from scripts/lib/tlh-install-paths.mjs.
path_is_protected_pi_config() {
  local path="$1"
  local pi_root pi_agent_root
  pi_root="$(realpath_for_compare "${HOME}/.pi")"
  pi_agent_root="$(realpath_for_compare "${HOME}/.pi/agent")"
  path_within_or_equal "${pi_root}" "${path}" \
    || path_within_or_equal "${pi_agent_root}" "${path}" \
    || path_within_existing_identity "${pi_root}" "${path}" \
    || path_within_existing_identity "${pi_agent_root}" "${path}"
}

path_is_dangerous_recursive_target() {
  local path="$1"
  local compare_path="${2:-$1}"
  local home_normalized home_compare candidate cursor root home_path
  local -a system_roots=(
    "/Applications"
    "/Library"
    "/System"
    "/Users"
    "/Volumes"
    "/bin"
    "/boot"
    "/dev"
    "/etc"
    "/home"
    "/lib"
    "/lib64"
    "/media"
    "/mnt"
    "/opt"
    "/private"
    "/private/etc"
    "/private/tmp"
    "/private/var"
    "/private/var/tmp"
    "/proc"
    "/root"
    "/run"
    "/sbin"
    "/srv"
    "/tmp"
    "/usr"
    "/var"
    "/var/tmp"
  )
  local -a candidate_paths=("${path}")
  local -a home_paths=()

  if [[ "${compare_path}" != "${path}" ]]; then
    candidate_paths+=("${compare_path}")
  fi

  home_normalized="$(normalize_path "${HOME}")"
  home_compare="$(realpath_for_compare "${HOME}")"
  home_paths+=("${home_normalized}")
  if [[ "${home_compare}" != "${home_normalized}" ]]; then
    home_paths+=("${home_compare}")
  fi

  for candidate in "${candidate_paths[@]}"; do
    [[ "${candidate}" == "/" ]] && return 0

    for home_path in "${home_paths[@]}"; do
      [[ "${candidate}" == "${home_path}" ]] && return 0

      cursor="${home_path}"
      while [[ "${cursor}" != "/" ]]; do
        cursor="$(dirname "${cursor}")"
        [[ "${candidate}" == "${cursor}" ]] && return 0
      done
    done

    for root in "${system_roots[@]}"; do
      [[ "${candidate}" == "${root}" ]] && return 0
    done
  done

  return 1
}

tlh_ownership_marker_path() {
  printf '%s/tlh/install-state.json\n' "$1"
}

has_tlh_ownership_marker() {
  local agent_dir="$1"
  local marker marker_dir agent_dir_physical marker_physical

  marker="$(tlh_ownership_marker_path "${agent_dir}")"
  marker_dir="$(dirname "${marker}")"

  [[ -d "${marker_dir}" ]] || return 1
  [[ -f "${marker}" ]] || return 1
  [[ ! -L "${marker_dir}" ]] || return 1
  [[ ! -L "${marker}" ]] || return 1

  agent_dir_physical="$(realpath_for_compare "${agent_dir}")"
  marker_physical="$(realpath_for_compare "${marker}")"
  path_within_or_equal "${agent_dir_physical}" "${marker_physical}"
}

wrapper_file_has_tlh_marker() {
  local path="$1"
  local marker_line=""

  [[ -f "${path}" ]] || return 1
  marker_line="$(awk 'NR == 3 { sub(/\r$/, ""); print; exit }' "${path}" 2>/dev/null || true)"
  [[ "${marker_line}" == "${TLH_WRAPPER_MARKER_LINE}" ]]
}

wrapper_symlink_target_path() {
  local path="$1"
  local target=""

  target="$(readlink "${path}")" || return 1
  if [[ "${target}" == /* ]]; then
    normalize_path "${target}"
  else
    normalize_path "$(dirname "${path}")/${target}"
  fi
}

wrapper_symlink_is_tlh_owned() {
  local path="$1" profile_root="$2" profile_root_compare="$3"
  local target_path=""

  target_path="$(wrapper_symlink_target_path "${path}")" || return 1
  path_within_or_equal "${profile_root}" "${target_path}" || path_within_or_equal "${profile_root_compare}" "${target_path}"
}

need_value() {
  local flag="$1" value="${2:-}"
  if [[ -z "${value}" || "${value}" == -* ]]; then
    die "${flag} requires a value"
  fi
  printf '%s\n' "${value}"
}

# ── install-state parser ───────────────────────────────────────────────────────
# Reads piInstalledByTlh from install-state.json without node.
# Returns "true", "false", or "absent" (file missing, field missing, malformed).
# Handles CRLF line endings, trailing commas, and varying whitespace.

read_pi_installed_by_tlh() {
  local state_file="$1"
  if [[ ! -f "${state_file}" ]]; then
    printf 'absent\n'
    return 0
  fi
  # Grep the file directly: never use `producer | grep -q` under pipefail, because
  # grep -q exits on first match and a producer that is still writing (e.g. uutils
  # tr) gets SIGPIPE, which pipefail turns into a false negative. Patterns stop at
  # true/false, so a trailing CR on CRLF lines is irrelevant; whitespace around
  # the colon is tolerated.
  if grep -qE '"piInstalledByTlh"[[:space:]]*:[[:space:]]*true' "${state_file}"; then
    printf 'true\n'
    return 0
  fi
  if grep -qE '"piInstalledByTlh"[[:space:]]*:[[:space:]]*false' "${state_file}"; then
    printf 'false\n'
    return 0
  fi
  printf 'absent\n'
}

# ── removal helper ─────────────────────────────────────────────────────────────
# Prints "+ <cmd>" before running in --verbose mode. Never called in --dry-run.

removal_run() {
  if [[ "${VERBOSE}" == "true" ]]; then
    say "  + $*"
  fi
  "$@"
}

# ── Herdr.app program entry cleanup ────────────────────────────────────────────
# Removes programs.tlh from <app home>/programs.json and the <app home>/tlh/ icon
# folder. Mirrors the installer's app-home resolution (scripts/lib/tlh-install-herdr-app.mts):
# trimmed HERDR_APP_HOME with ~ expansion, else ~/.config/herdr-app. Runs regardless
# of the tlh.herdrApp.enabled opt-out. The app home and existing backups are kept.

HERDR_ACTED=false
HERDR_TLH_PROGRAM_KEY="tlh"
HERDR_TLH_ICON_DIRECTORY="tlh"
HERDR_TLH_ICON_FILENAME="tlh.svg"
HERDR_PROGRAMS_BACKUP_MARKER="herdr"

# Node helper (JSON edit). Reads HERDR_PROGRAMS_PATH, HERDR_PROGRAM_KEY,
# HERDR_BACKUP_MARKER, HERDR_DRY_RUN, HERDR_OWN_WRAPPER. Prints one status on stdout:
#   absent | removed | would-remove | foreign: <run> (entry owned by another install) ; exits 3 with a reason on stderr when the
# file must be left untouched.
HERDR_NODE_SCRIPT='
const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const target = process.env.HERDR_PROGRAMS_PATH;
const appHome = path.dirname(target);
const inspect = () => {
  if (!fs.lstatSync(appHome).isDirectory()) throw new Error("app home is not a directory");
  return fs.lstatSync(target, { bigint: true });
};
const checkFile = (file, original) => {
  if (!file.isFile()) throw new Error("non-regular programs.json");
  if (original && (file.dev !== original.dev || file.ino !== original.ino || file.mode !== original.mode ||
      file.size !== original.size || file.mtimeNs !== original.mtimeNs || file.ctimeNs !== original.ctimeNs)) {
    throw new Error("programs.json changed during uninstall");
  }
};
const key = process.env.HERDR_PROGRAM_KEY;
const physical = (p) => {
  let candidate = path.resolve(p);
  const tail = [];
  for (;;) {
    try { return path.join(fs.realpathSync(candidate), ...tail); } catch {}
    const parent = path.dirname(candidate);
    if (parent === candidate) return path.resolve(p);
    tail.unshift(path.basename(candidate));
    candidate = parent;
  }
};
const fail = (reason) => { process.stderr.write(reason + "\n"); process.exit(3); };
let original, bytes;
try {
  original = inspect();
  checkFile(original);
  // A pipe can replace a regular file before open, including during a dry run.
  const { O_RDONLY, O_NOFOLLOW = 0, O_NONBLOCK = 0 } = fs.constants;
  const fd = fs.openSync(target, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    checkFile(fs.fstatSync(fd, { bigint: true }), original);
    bytes = fs.readFileSync(fd);
  } finally { fs.closeSync(fd); }
  checkFile(inspect(), original);
} catch (error) { fail("unreadable (" + error.message + ")"); }
let doc;
try { doc = JSON.parse(bytes.toString("utf8").replace(/^\uFEFF/, "")); }
catch (error) { fail("invalid JSON (" + error.message + ")"); }
const isObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
if (!isObject(doc)) fail("JSON root is not an object");
if (doc.programs !== undefined && !isObject(doc.programs)) fail("\"programs\" is not an object");
if (!isObject(doc.programs) || !Object.prototype.hasOwnProperty.call(doc.programs, key)) {
  process.stdout.write("absent\n");
  process.exit(0);
}
const entry = doc.programs[key];
const run = isObject(entry) ? entry.run : undefined;
if (run !== undefined) {
  // Resolve live: this runs before any wrapper/profile deletion.
  const single = Array.isArray(run) && run.length === 1 && typeof run[0] === "string";
  // Raw segments: a "." or ".." would be collapsed lexically before symlinks resolve.
  const plain = single && run[0] !== "" && path.isAbsolute(run[0]) &&
    !run[0].split(/[\\/]+/).some((segment) => segment === "." || segment === "..");
  const own = plain && physical(run[0]) === physical(process.env.HERDR_OWN_WRAPPER);
  if (!own) {
    const shown = Array.isArray(run) ? run.map(String).join(" ") : JSON.stringify(run);
    process.stdout.write("foreign: " + shown.replace(/\s+/g, " ") + "\n");
    process.exit(0);
  }
}
if (process.env.HERDR_DRY_RUN === "true") {
  process.stdout.write("would-remove\n");
  process.exit(0);
}
try {
  checkFile(inspect(), original);
  const mode = Number(original.mode & 0o777n);
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const base = target + ".backup-" + process.env.HERDR_BACKUP_MARKER + "-" + stamp;
  let backup = null;
  for (let n = 0; n < 100 && backup === null; n += 1) {
    const candidate = n === 0 ? base : base + "-" + n;
    try { fs.writeFileSync(candidate, bytes, { flag: "wx", mode }); backup = candidate; }
    catch (error) { if (error.code !== "EEXIST") throw error; }
  }
  if (backup === null) throw new Error("no free backup name");
  process.stderr.write("backup: " + backup + "\n");
  const { [key]: _removed, ...programs } = doc.programs;
  const next = JSON.stringify({ ...doc, programs }, null, 2) + "\n";
  const temp = path.join(path.dirname(target), "." + path.basename(target) + "." + randomUUID() + ".tmp");
  checkFile(inspect(), original);
  const fd = fs.openSync(temp, "wx", mode);
  let owned;
  const sameTemp = () => {
    const file = fs.lstatSync(temp, { throwIfNoEntry: false });
    return owned && file && file.dev === owned.dev && file.ino === owned.ino;
  };
  try {
    try {
      owned = fs.fstatSync(fd);
      fs.writeFileSync(fd, next);
      fs.fchmodSync(fd, mode);
    } finally { fs.closeSync(fd); }
    if (!sameTemp()) throw new Error("temporary file changed during uninstall");
    checkFile(inspect(), original);
    fs.renameSync(temp, target);
  } catch (error) {
    if (sameTemp()) fs.unlinkSync(temp);
    throw error;
  }
} catch (error) { fail("failed to update (" + error.message + ")"); }
process.stdout.write("removed\n");
'

# Returns 0 when the physically resolved app home (symlinked ancestors included) is
# normal Pi config, inside/equal to the TLH agent dir, profile root, or runtime dir
# being uninstalled, or equals $HOME or /.
herdr_app_home_protected() {
  local phys root
  phys="$(realpath_for_compare "$1")"
  [[ "${phys}" == "/" || "${phys}" == "${HOME_COMPARE}" ]] && return 0
  path_is_protected_pi_config "${phys}" && return 0
  for root in "${AGENT_DIR_COMPARE}" "${PROFILE_ROOT_COMPARE}" "$(realpath_for_compare "${RUNTIME_DIR}")"; do
    # A profile root equal to $HOME must not make the whole home protected.
    [[ "${root}" == "${HOME_COMPARE}" || "${root}" == "/" ]] && continue
    path_within_or_equal "${root}" "${phys}" && return 0
  done
  return 1
}

herdr_app_cleanup() {
  local configured app_home programs_path icon_dir state="absent" node_out node_err node_status line
  configured="${HERDR_APP_HOME:-}"
  configured="${configured#"${configured%%[![:space:]]*}"}"
  configured="${configured%"${configured##*[![:space:]]}"}"
  if [[ -n "${configured}" ]]; then
    app_home="$(normalize_path "${configured}")"
  else
    app_home="${HOME}/.config/herdr-app"
  fi
  [[ -d "${app_home}" ]] || return 0

  # The app home may itself be a symlink (dotfile managers): resolve it once and
  # use the physical path for every check, edit, and removal below.
  local physical_home
  physical_home="$(realpath_for_compare "${app_home}")"
  if [[ "${physical_home}" != "${app_home}" ]]; then
    log "Herdr.app home ${app_home} resolves to ${physical_home}"
    app_home="${physical_home}"
  fi
  [[ -d "${app_home}" ]] || return 0

  if herdr_app_home_protected "${app_home}"; then
    warn "not touching Herdr.app files: the app home (${app_home}) resolves to a protected location (normal Pi config, the TLH profile being uninstalled, \$HOME, or /); check HERDR_APP_HOME"
    return 0
  fi

  programs_path="${app_home}/programs.json"
  icon_dir="${app_home}/${HERDR_TLH_ICON_DIRECTORY}"

  if [[ -L "${programs_path}" ]]; then
    warn "not editing Herdr.app programs.json: refusing to modify a symlink (${programs_path}); leaving the TLH entry and icon in place"
    return 0
  elif [[ -e "${programs_path}" ]]; then
    if ! command -v node >/dev/null 2>&1; then
      warn "node not found on PATH; the Herdr.app TLH entry and icon were left in place."
      warn "To remove manually: only if the \"${HERDR_TLH_PROGRAM_KEY}\" entry's \"run\" is exactly ${WRAPPER_PATH} (or absent), delete that entry from \"programs\" in ${programs_path} (back up programs.json first). Then, only if ${icon_dir} is a real directory (not a symlink), remove $(printf '%q' "${icon_dir}/${HERDR_TLH_ICON_FILENAME}") and rmdir -- $(printf '%q' "${icon_dir}") if it is empty."
      return 0
    fi
    node_err="$(mktemp)"
    node_status=0
    node_out="$(HERDR_PROGRAMS_PATH="${programs_path}" HERDR_PROGRAM_KEY="${HERDR_TLH_PROGRAM_KEY}" \
      HERDR_BACKUP_MARKER="${HERDR_PROGRAMS_BACKUP_MARKER}" HERDR_DRY_RUN="${DRY_RUN}" \
      HERDR_OWN_WRAPPER="${WRAPPER_PATH}" node -e "${HERDR_NODE_SCRIPT}" 2>"${node_err}")" || node_status=$?
    if [[ "${node_status}" -ne 0 ]]; then
      warn "not editing Herdr.app programs.json (${programs_path}): $(tr '\n' ' ' < "${node_err}"); leaving the TLH entry and icon in place"
      rm -f "${node_err}"
      return 0
    fi
    while IFS= read -r line; do
      if [[ "${line}" == backup:* ]]; then
        log "Backed up Herdr.app programs.json to: ${line#backup: }"
      fi
    done < "${node_err}"
    rm -f "${node_err}"
    state="${node_out}"
    case "${state}" in
      foreign:*)
        say "Leaving the Herdr.app TLH entry and icon folder untouched: the entry is owned by another install (run:${state#foreign:}), not this wrapper (${WRAPPER_PATH})"
        return 0
        ;;
      removed)
        HERDR_ACTED=true
        say "Removed the TLH entry from Herdr.app programs.json: ${programs_path}"
        ;;
      would-remove)
        HERDR_ACTED=true
        say "would remove the TLH entry from Herdr.app programs.json: ${programs_path}"
        ;;
    esac
  fi

  local icon_file="${icon_dir}/${HERDR_TLH_ICON_FILENAME}"
  if [[ "${state}" != "removed" && "${state}" != "would-remove" ]]; then
    # This run did not remove an entry it owns, so the icon folder is not ours to delete.
    if [[ -e "${icon_dir}" || -L "${icon_dir}" ]]; then
      say "Leaving the Herdr.app icon folder in place (no TLH entry was removed by this run): ${icon_dir}"
    fi
    return 0
  fi

  if [[ -L "${icon_dir}" ]]; then
    warn "not removing Herdr.app icon folder: refusing to remove a symlink (${icon_dir})"
  elif [[ -d "${icon_dir}" ]]; then
    HERDR_ACTED=true
    if [[ "${DRY_RUN}" == "true" ]]; then
      if [[ -f "${icon_file}" && ! -L "${icon_file}" ]]; then
        say "would remove the TLH icon file: ${icon_file}"
      fi
      say "would remove the Herdr.app icon folder only if it is empty: ${icon_dir}"
    elif [[ -L "${app_home}" || ! -d "${app_home}" || -L "${icon_dir}" || ! -d "${icon_dir}" ]]; then
      # Re-check right before the removal: the paths may have changed since above.
      warn "not removing Herdr.app icon folder: ${icon_dir} or the app home changed during uninstall"
    else
      if [[ -L "${icon_file}" ]]; then
        warn "not removing Herdr.app icon file: refusing to remove a symlink (${icon_file})"
      elif [[ -f "${icon_file}" ]]; then
        say "Removing Herdr.app TLH icon: ${icon_file}"
        removal_run rm -f -- "${icon_file}"
      fi
      if removal_run rmdir -- "${icon_dir}" 2>/dev/null; then
        say "Removed empty Herdr.app TLH icon folder: ${icon_dir}"
      else
        say "Kept Herdr.app icon folder (not empty): ${icon_dir}"
      fi
    fi
  elif [[ -e "${icon_dir}" ]]; then
    warn "not removing Herdr.app icon path: ${icon_dir} is not a directory"
  fi
}

# ── advisory section ───────────────────────────────────────────────────────────
# Always printed at end, regardless of --quiet.

print_advisory() {
  say ""
  say "Advisory:"
  if [[ -e "${HOME}/.pi" ]]; then
    say "  ~/.pi still exists (normal Pi config — not removed by tlh uninstall)."
    say "  To remove it manually: rm -rf \"${HOME}/.pi\""
  fi
  local pi_path=""
  pi_path="$(command -v pi 2>/dev/null || true)"
  if [[ -n "${pi_path}" ]]; then
    say "  pi is on PATH: ${pi_path}"
    say "  A separately-installed pi was left in place (manage it independently)."
  fi
  say "  Repo-local .gnosis/ and .tickets/ data is per-repo and was not modified."
}

# ── usage ──────────────────────────────────────────────────────────────────────

usage() {
  cat <<'USAGE'
Usage: uninstall.sh [options]

Uninstall The Last Harness isolated profile, tlh wrapper command, and
optionally the global pi coding-agent package installed by the tlh installer.

Normal Pi config at ~/.pi/agent is never touched by this script.

Options:
  --dry-run              Print planned actions without performing any removals.
  --force-include-pi     Remove pi/runtime even when install-state says
                           piInstalledByTlh=false or the field is absent.
                           For legacy ~/.local pi: required to perform removal;
                           without this flag the pi is never auto-removed to
                           protect user-owned installations.
  --keep-pi              Skip pi/runtime removal even when install-state says
                           piInstalledByTlh=true.
  --agent-dir DIR        Override isolated agent dir (default: ~/.the-last-harness/agent).
                           Only the agent dir is removed; parent dir is cleaned up only if empty.
  --bin-dir DIR          Override wrapper install dir (default: ~/.local/bin).
  --wrapper-name NAME    Override wrapper command basename (default: tlh).
  --quiet                Suppress non-essential output (errors and summary always shown).
  --verbose              Print each removal command before executing it.
  -h, --help             Show this help.

The Herdr.app TLH program entry (HERDR_APP_HOME, default ~/.config/herdr-app)
is removed too, regardless of tlh.herdrApp.enabled, but only when this install
owns it (no run, or run is this wrapper); then tlh/tlh.svg is deleted and tlh/
removed if empty. Protected app homes (~/.pi, the TLH profile, $HOME, /) are refused.

Notes:
  --force-include-pi and --keep-pi are mutually exclusive.
  Any path under ~/.pi or ~/.pi/agent is refused (normal Pi config safety guard).
  Repo-local .gnosis/ and .tickets/ data is per-repo and is never removed.

One-line uninstall (from release asset):
  curl -fsSL https://github.com/diegopetrucci/the-last-harness/releases/latest/download/uninstall.sh | bash
USAGE
}

# ── flag parsing ───────────────────────────────────────────────────────────────

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dry-run)
      DRY_RUN=true
      shift
      ;;
    --force-include-pi)
      FORCE_INCLUDE_PI=true
      shift
      ;;
    --keep-pi)
      KEEP_PI=true
      shift
      ;;
    --agent-dir)
      AGENT_DIR_INPUT="$(need_value "$1" "${2:-}")"
      shift 2
      ;;
    --agent-dir=*)
      AGENT_DIR_INPUT="${1#--agent-dir=}"
      [[ -n "${AGENT_DIR_INPUT}" ]] || die "--agent-dir requires a value"
      shift
      ;;
    --bin-dir)
      BIN_DIR_INPUT="$(need_value "$1" "${2:-}")"
      shift 2
      ;;
    --bin-dir=*)
      BIN_DIR_INPUT="${1#--bin-dir=}"
      [[ -n "${BIN_DIR_INPUT}" ]] || die "--bin-dir requires a value"
      shift
      ;;
    --wrapper-name)
      WRAPPER_NAME="$(need_value "$1" "${2:-}")"
      shift 2
      ;;
    --wrapper-name=*)
      WRAPPER_NAME="${1#--wrapper-name=}"
      [[ -n "${WRAPPER_NAME}" ]] || die "--wrapper-name requires a value"
      shift
      ;;
    --quiet)
      QUIET=true
      VERBOSE=false
      shift
      ;;
    --verbose)
      VERBOSE=true
      QUIET=false
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      die "unknown option: $1"
      ;;
  esac
done

# ── conflict check ─────────────────────────────────────────────────────────────

if [[ "${FORCE_INCLUDE_PI}" == "true" && "${KEEP_PI}" == "true" ]]; then
  die "--force-include-pi and --keep-pi are mutually exclusive; pass only one" 2
fi

# ── resolve paths ──────────────────────────────────────────────────────────────

HOME_NORMALIZED="$(normalize_path "${HOME}")"
HOME_COMPARE="$(realpath_for_compare "${HOME_NORMALIZED}")"
AGENT_DIR="$(normalize_path "${AGENT_DIR_INPUT}")"
PROFILE_ROOT="$(normalize_path "$(dirname "${AGENT_DIR}")")"
SYMLINKED_AGENT_PARENT="$(find_symlinked_existing_parent_component "${AGENT_DIR}" "${HOME_NORMALIZED}" "${HOME_COMPARE}" || true)"
AGENT_DIR_COMPARE="$(realpath_for_compare "${AGENT_DIR_INPUT}")"
PROFILE_ROOT_COMPARE="$(realpath_for_compare "${PROFILE_ROOT}")"
BIN_DIR="$(realpath_for_compare "${BIN_DIR_INPUT}")"
WRAPPER_PATH="${BIN_DIR}/${WRAPPER_NAME}"
INSTALL_STATE="$(tlh_ownership_marker_path "${AGENT_DIR}")"
RUNTIME_DIR="${PROFILE_ROOT}/runtime"
RUNTIME_BIN="${RUNTIME_DIR}/bin/pi"

# True when $1 is a regular non-symlink file whose line 1 is exactly '{' and line 2
# is exactly '  "name": "tlh-pi-runtime",' (generator/npm shape; fail-closed).
runtime_manifest_is_tlh_owned() {
  local _manifest="$1" _l1 _l2
  [[ -f "${_manifest}" && ! -L "${_manifest}" ]] || return 1
  _l1="$(sed -n '1p' "${_manifest}" 2>/dev/null || true)"
  _l2="$(sed -n '2p' "${_manifest}" 2>/dev/null || true)"
  [[ "${_l1}" == '{' && "${_l2}" == '  "name": "tlh-pi-runtime",' ]]
}

# ── locks of interrupted operations ────────────────────────────────────────────

# Prints ID, process group and state of every process. Slim containers have no ps.
list_processes() {
  if [[ -r /proc/self/stat ]]; then
    cat /proc/[0-9]*/stat 2>/dev/null |
      sed -n 's/^\([0-9]*\) (.*) \([^ ]\) [0-9]* \([0-9]*\) .*/\1 \3 \2/p'
  else
    /bin/ps -A -o pid,pgid,stat
  fi
}

# True when neither process $1 nor any process of group $2 runs; "-" matches none.
# Exited processes that were never collected don't count. An unreadable process
# list is never proof.
none_running() {
  local _pid _group _state _listed=false
  while read -r _pid _group _state; do
    if [[ "${_pid}" == "$$" ]]; then _listed=true; fi
    if [[ "${_state}" != Z* && ( "${_pid}" == "$1" || "${_group}" == "$2" ) ]]; then return 1; fi
  done < <(list_processes)
  [[ "${_listed}" == "true" ]]
}

# Source of truth: recoverProfileOperation in scripts/lib/tlh-install-paths.mts.
# Unlike the installer, always wait for the whole process group: an orphan of the
# staging phase still writes the runtime that is about to be removed.
# Sets ABANDONED_OWNER, the only name that may be removed from the lock.
find_abandoned_operation() {
  local _owners=("${OPERATION_LOCK}"/*)
  local _token='^(staging|writer)-([a-f0-9]+)-[1-9][0-9]*-([1-9][0-9]*)-[a-f0-9-]{36}$'
  [[ ! -L "${OPERATION_LOCK}" && ${#_owners[@]} -eq 1 ]] || return 1
  [[ "${_owners[0]##*/}" =~ ${_token} ]] || return 1
  [[ "${BASH_REMATCH[2]}" == "$(uname -n | tr -d '\n' | od -An -v -tx1 | tr -d ' \n')" ]] || return 1
  none_running - "${BASH_REMATCH[3]}" || return 1
  ABANDONED_OWNER="${_owners[0]}"
}

# Source of truth: acquireInstallLock in scripts/lib/tlh-install-runtime.mts.
runtime_lock_is_abandoned() {
  local _owner='^\{"pid":([1-9][0-9]*),"hostname":"([^"\\]+)",'
  [[ -f "$1/owner.json" && ! -L "$1" && "$(cat "$1/owner.json")" =~ ${_owner} ]] || return 1
  [[ "${BASH_REMATCH[2]}" == "$(uname -n)" ]] && none_running "${BASH_REMATCH[1]}" -
}

# ── safety guard: refuse any path under normal Pi config (~/.pi) ───────────────
# Runs before wrapper-name character validation so that traversal via ".." in
# WRAPPER_NAME (e.g. "../.pi/agent/foo") is caught here rather than by the
# simpler character-class check below.

if path_is_protected_pi_config "${AGENT_DIR_COMPARE}"; then
  die "refusing to operate: --agent-dir is inside normal Pi config root (${AGENT_DIR_INPUT})"
fi
if path_is_protected_pi_config "${PROFILE_ROOT_COMPARE}"; then
  die "refusing to operate: profile root is inside normal Pi config root (${PROFILE_ROOT})"
fi
if path_is_protected_pi_config "${BIN_DIR}"; then
  die "refusing to operate: --bin-dir is inside normal Pi config root (${BIN_DIR_INPUT})"
fi
if path_is_protected_pi_config "$(realpath_for_compare "${WRAPPER_PATH}")"; then
  die "refusing to operate: resolved wrapper path is inside normal Pi config root (${WRAPPER_PATH})"
fi

# ── wrapper name validation ────────────────────────────────────────────────────

if [[ ! "${WRAPPER_NAME}" =~ ^[A-Za-z0-9._-]+$ ]]; then
  die "--wrapper-name must be a simple command name (letters, numbers, dot, underscore, dash)"
fi

# ── validate agent-dir removal target ─────────────────────────────────────────

if [[ -n "${SYMLINKED_AGENT_PARENT}" ]]; then
  die "refusing to operate: --agent-dir traverses symlinked parent component (${SYMLINKED_AGENT_PARENT})"
fi

if path_is_dangerous_recursive_target "${AGENT_DIR}" "${AGENT_DIR_COMPARE}"; then
  die "refusing dangerous recursive --agent-dir target: ${AGENT_DIR}"
fi

# Acquire before reading ownership or building a removal plan. The common
# parent survives both recursive removals. Never break a foreign lock by age.
OPERATION_LOCK="${PROFILE_ROOT}/.tlh-profile-operation.lock"
OPERATION_OWNER="${OPERATION_LOCK}/uninstall-$$-${RANDOM}"
release_profile_operation() {
  rmdir "${OPERATION_OWNER}" 2>/dev/null || return 0
  rmdir "${OPERATION_LOCK}" 2>/dev/null || return 0
  if [[ "${AGENT_DIR_EXISTS:-false}" == "true" || "${PI_REMOVE_MODE:-none}" == "runtime" ]]; then
    rmdir "${PROFILE_ROOT}" 2>/dev/null || true
  fi
}
if [[ "${DRY_RUN}" != "true" && -d "${PROFILE_ROOT}" ]]; then
  if find_abandoned_operation && rmdir "${ABANDONED_OWNER}" 2>/dev/null; then
    rmdir "${OPERATION_LOCK}" 2>/dev/null || true
  fi
  mkdir -m 700 "${OPERATION_LOCK}" 2>/dev/null ||
    die "Another TLH install, update or uninstall may be running. Check ${OPERATION_LOCK} before retrying."
  mkdir "${OPERATION_OWNER}" || die "Could not record ownership of ${OPERATION_LOCK}"
  trap release_profile_operation EXIT
elif [[ -e "${OPERATION_LOCK}" || -L "${OPERATION_LOCK}" ]] && ! find_abandoned_operation; then
  die "Another TLH install, update or uninstall may be running. Check ${OPERATION_LOCK} before retrying."
fi

# ── detect what exists ────────────────────────────────────────────────────────
# Use the agent dir (not the profile root) as the presence signal for TLH
# content. An empty parent directory created by e.g. mktemp is not a signal.

WRAPPER_EXISTS=false
WRAPPER_REMOVE=false
WRAPPER_SKIP_REASON=""
WRAPPER_TARGET_LITERAL=""
AGENT_DIR_EXISTS=false
AGENT_DIR_PRESENT=false
AGENT_DIR_SKIP_REASON=""
[[ -e "${WRAPPER_PATH}" || -L "${WRAPPER_PATH}" ]] && WRAPPER_EXISTS=true
[[ -e "${AGENT_DIR}" || -L "${AGENT_DIR}" ]] && AGENT_DIR_PRESENT=true

if [[ "${WRAPPER_EXISTS}" == "true" ]]; then
  if [[ -L "${WRAPPER_PATH}" ]]; then
    WRAPPER_TARGET_LITERAL="$(readlink "${WRAPPER_PATH}" 2>/dev/null || true)"
    if wrapper_symlink_is_tlh_owned "${WRAPPER_PATH}" "${PROFILE_ROOT}" "${PROFILE_ROOT_COMPARE}"; then
      WRAPPER_REMOVE=true
    else
      WRAPPER_SKIP_REASON="existing symlink target is outside the TLH profile"
      if [[ -n "${WRAPPER_TARGET_LITERAL}" ]]; then
        WRAPPER_SKIP_REASON+=" (${WRAPPER_TARGET_LITERAL})"
      fi
    fi
  elif [[ -f "${WRAPPER_PATH}" ]]; then
    if wrapper_file_has_tlh_marker "${WRAPPER_PATH}"; then
      WRAPPER_REMOVE=true
    else
      WRAPPER_SKIP_REASON="existing file is not managed by The Last Harness installer"
    fi
  else
    WRAPPER_SKIP_REASON="existing path is not a regular file or symlink"
  fi
fi

if [[ "${AGENT_DIR_PRESENT}" == "true" ]]; then
  if [[ -L "${AGENT_DIR}" ]]; then
    die "refusing to remove symlinked --agent-dir: ${AGENT_DIR}"
  fi
  if [[ ! -d "${AGENT_DIR}" ]]; then
    die "refusing to remove non-directory --agent-dir: ${AGENT_DIR}"
  fi
  if ! has_tlh_ownership_marker "${AGENT_DIR}"; then
    AGENT_DIR_SKIP_REASON="existing --agent-dir has no TLH install-state marker at ${INSTALL_STATE}; preserving it. Inspect and remove it manually only after confirming it is a leftover from a failed TLH install and is not user-owned"
  else
    AGENT_DIR_EXISTS=true
  fi
fi

# ── parse install-state; compute pi-removal decision ──────────────────────────
# Unmarked or invalid private runtimes are skipped.

PI_STATE="$(read_pi_installed_by_tlh "${INSTALL_STATE}")"

REMOVE_PI=false
PI_SKIP_REASON=""

if [[ "${KEEP_PI}" == "true" ]]; then
  REMOVE_PI=false
  PI_SKIP_REASON="--keep-pi flag"
elif [[ "${FORCE_INCLUDE_PI}" == "true" ]]; then
  REMOVE_PI=true
elif [[ "${PI_STATE}" == "true" ]]; then
  REMOVE_PI=true
else
  REMOVE_PI=false
  if [[ "${PI_STATE}" == "false" ]]; then
    PI_SKIP_REASON="install-state: piInstalledByTlh=false"
  else
    PI_SKIP_REASON="install-state absent or piInstalledByTlh field missing"
  fi
fi

# ── disambiguate what pi/runtime removal means (new-model vs legacy) ───────────
# Never delete ~/.local/bin/pi without --force-include-pi.

PI_REMOVE_MODE="none"   # "runtime" | "runtime-package" | "legacy" | "none"
PI_UNINSTALL_DISPLAY=""
# Set to true when lib/package.json / lib/package-lock.json match the TLH runtime
# manifest structure (line 1 = '{', line 2 = '  "name": "tlh-pi-runtime",').
# Source of truth: TLH_RUNTIME_MANIFEST_NAME in scripts/lib/tlh-install-runtime.mts.
_RUNTIME_PKG_JSON_REMOVE=false
_RUNTIME_LOCK_JSON_REMOVE=false

if [[ -d "${RUNTIME_DIR}" && "${KEEP_PI}" != "true" ]]; then
  # ── ownership gate ──────────────────────────────────────────────────────────
  # Evaluated regardless of REMOVE_PI / install-state (piInstalledByTlh).
  # The marker is the authoritative ownership signal; install-state is
  # non-gating for the marked private-runtime path.
  _runtime_marker_file="${RUNTIME_DIR}/${RUNTIME_MARKER_FILENAME}"
  _runtime_marker_valid=false
  _runtime_gate_skip_reason=""
  _runtime_marker_origin=""

  if [[ -L "${RUNTIME_DIR}" ]]; then
    _runtime_gate_skip_reason="${RUNTIME_DIR} is a symlink; cannot verify TLH ownership"
  elif [[ -L "${_runtime_marker_file}" ]]; then
    _runtime_gate_skip_reason="ownership marker ${_runtime_marker_file} is a symlink; cannot verify TLH ownership"
  elif [[ ! -f "${_runtime_marker_file}" ]]; then
    _runtime_gate_skip_reason="${RUNTIME_DIR} looks like a TLH pi runtime but has no valid TLH runtime ownership marker at ${_runtime_marker_file}. Not removing to protect co-located files"
  else
    # Trust only the installer's exact JSON.stringify marker shape (one trailing LF allowed).
    _marker_pattern='^\{"schemaVersion":1,"packageName":"([^"\\[:cntrl:]]*)","runtimeAbsPath":"([^"\\[:cntrl:]]+)","origin":"(created|migrated)"\}$'
    _marker_raw=""
    if IFS= read -r -d '' _marker_raw < "${_runtime_marker_file}"; then
      _marker_raw=""
    fi

    if [[ ! "${_marker_raw%$'\n'}" =~ ${_marker_pattern} ]]; then
      _runtime_gate_skip_reason="${RUNTIME_DIR} looks like a TLH pi runtime but its ownership marker is not valid TLH marker JSON: ${_runtime_marker_file}"
    elif [[ "${BASH_REMATCH[1]}" != "${PI_PACKAGE_NAME}" ]]; then
      _runtime_gate_skip_reason="${RUNTIME_DIR} looks like a TLH pi runtime but its ownership marker is invalid: ${_runtime_marker_file} (expected packageName '${PI_PACKAGE_NAME}', got '${BASH_REMATCH[1]}')"
    else
      _mpath="${BASH_REMATCH[2]}"
      _morigin="${BASH_REMATCH[3]}"
      _runtime_real="$(realpath_for_compare "${RUNTIME_DIR}")"
      if [[ "${_mpath}" != "${_runtime_real}" ]]; then
        _runtime_gate_skip_reason="ownership marker runtimeAbsPath '${_mpath}' does not match realpath '${_runtime_real}' of ${RUNTIME_DIR}"
      else
        _runtime_marker_valid=true
        _runtime_marker_origin="${_morigin}"
      fi
    fi
  fi

  # Build a safely shell-quoted removal hint once; printf '%q' handles any
  # special characters in RUNTIME_DIR (spaces, quotes, $, backticks, etc.).
  _runtime_rm_hint="$(printf 'rm -rf -- %q' "${RUNTIME_DIR}")"

  _abandoned_runtime_lock=""
  if runtime_lock_is_abandoned "${RUNTIME_DIR}/.tlh-runtime-install.lock"; then
    _abandoned_runtime_lock="${RUNTIME_DIR}/.tlh-runtime-install.lock"
  fi

  if [[ "${_runtime_marker_valid}" != "true" ]]; then
    # Ownership gate failed — SKIP with conditional manual-removal hint.
    REMOVE_PI=false
    PI_SKIP_REASON="${_runtime_gate_skip_reason}. If this is TLH's private runtime and you no longer need its contents, run: ${_runtime_rm_hint}; otherwise leave it"
  elif [[ -L "${RUNTIME_DIR}/lib" || -L "${RUNTIME_DIR}/bin" ]]; then
    # Symlinked runtime child — mirrors the installer's refusal to operate through symlinks.
    # Check before layout/migrated/created branches so neither npm uninstall, manifest
    # removal, lock removal, nor rm -rf runs against a potentially shared tree.
    REMOVE_PI=false
    PI_SKIP_REASON="TLH will not remove through a symlinked runtime child (${RUNTIME_DIR}/lib or ${RUNTIME_DIR}/bin is a symlink); not removing to protect co-located files. If this is TLH's private runtime and you no longer need its contents, run: ${_runtime_rm_hint}; otherwise leave it"
  elif [[ ! -f "${RUNTIME_BIN}" || ! -d "${RUNTIME_DIR}/lib/node_modules/${PI_PACKAGE_NAME}" ]]; then
    # Marker valid but positive pi layout absent.
    # Message-only: name the TLH-owned leftovers that exist (same names and
    # ownership checks as the migrated cleanup below) so they can be removed
    # manually. Nothing is deleted here.
    _leftover_list="$(printf '%q' "${RUNTIME_DIR}/${RUNTIME_MARKER_FILENAME}")"
    for _leftover_manifest in "${RUNTIME_DIR}/lib/package.json" "${RUNTIME_DIR}/lib/package-lock.json"; do
      if runtime_manifest_is_tlh_owned "${_leftover_manifest}"; then
        _leftover_list+=", $(printf '%q' "${_leftover_manifest}")"
      fi
    done
    for _leftover_lock in "${RUNTIME_DIR}/.tlh-runtime-install.lock" "${RUNTIME_DIR}/.tlh-runtime-install.lock.reclaim"; do
      if [[ -d "${_leftover_lock}" && ! -L "${_leftover_lock}" ]]; then
        _leftover_list+=", $(printf '%q' "${_leftover_lock}")"
      fi
    done
    REMOVE_PI=false
    PI_SKIP_REASON="${RUNTIME_DIR} has a valid TLH ownership marker but the expected pi layout is missing (expected ${RUNTIME_BIN} and ${RUNTIME_DIR}/lib/node_modules/${PI_PACKAGE_NAME}). TLH-owned leftover paths that currently exist (not removed): ${_leftover_list}. If this is TLH's private runtime and you no longer need its contents, run: ${_runtime_rm_hint}; otherwise leave it"
  elif [[ ( -z "${_abandoned_runtime_lock}" &&
            ( -e "${RUNTIME_DIR}/.tlh-runtime-install.lock" || -L "${RUNTIME_DIR}/.tlh-runtime-install.lock" ) ) ||
          -e "${RUNTIME_DIR}/.tlh-runtime-install.lock.reclaim" || -L "${RUNTIME_DIR}/.tlh-runtime-install.lock.reclaim" ]]; then
    die "Cannot verify an existing runtime install lock in ${RUNTIME_DIR}. Check for an active update before retrying."
  elif [[ "${_runtime_marker_origin}" == "migrated" ]]; then
    # Marker is authoritative: origin=migrated always removes surgically,
    # regardless of install-state or co-located packages.
    REMOVE_PI=true
    PI_REMOVE_MODE="runtime-package"
    PI_UNINSTALL_DISPLAY="npm uninstall -g --ignore-scripts --prefix \"${RUNTIME_DIR}\" ${PI_PACKAGE_NAME}"
    # Check whether TLH-owned runtime manifest files should also be removed.
    # Each file is checked independently: remove only when it is a regular
    # non-symlink file whose line 1 is exactly '{' and line 2 is exactly
    # '  "name": "tlh-pi-runtime",' — as written by the generator
    # (JSON.stringify with 2-space indent) and npm.  Any other shape keeps
    # the file (fail-closed; no greedy mid-line name match).
    _lib_pjson="${RUNTIME_DIR}/lib/package.json"
    _lib_lock="${RUNTIME_DIR}/lib/package-lock.json"
    if runtime_manifest_is_tlh_owned "${_lib_pjson}"; then
      _RUNTIME_PKG_JSON_REMOVE=true
    fi
    if runtime_manifest_is_tlh_owned "${_lib_lock}"; then
      _RUNTIME_LOCK_JSON_REMOVE=true
    fi
  else
    # origin=created: exclusivity check remains an advisory tripwire before rm -rf.
    # unexpected top-level entries can DOWNGRADE to SKIP, never upgrade to delete.
    _prev_shopt_state="$(shopt -p dotglob nullglob || true)"
    shopt -s dotglob nullglob
    _runtime_exclusive=true
    _runtime_unexpected_entry=""
    for _runtime_entry in "${RUNTIME_DIR}"/*; do
      [[ -e "${_runtime_entry}" || -L "${_runtime_entry}" ]] || continue
      [[ "${_runtime_entry}" != "${_abandoned_runtime_lock}" ]] || continue
      _runtime_basename="${_runtime_entry##*/}"
      case "${_runtime_basename}" in
        bin|lib|node-compile-cache|"${RUNTIME_MARKER_FILENAME}") ;;
        # Transient crash-recovery dirs produced by the staged npm-ci installer;
        # source of truth: RUNTIME_*_DIR_PREFIX in scripts/lib/tlh-install-runtime.mts.
        .tlh-runtime-staging-*|.tlh-runtime-previous-*|.tlh-runtime-failed-*) ;;
        *)
          _runtime_exclusive=false
          _runtime_unexpected_entry="${_runtime_entry}"
          break
          ;;
      esac
    done
    eval "${_prev_shopt_state}"
    if [[ "${_runtime_exclusive}" == "true" ]]; then
      REMOVE_PI=true
      PI_REMOVE_MODE="runtime"
      PI_UNINSTALL_DISPLAY="rm -rf \"${RUNTIME_DIR}\""
    else
      REMOVE_PI=false
      PI_SKIP_REASON="${RUNTIME_DIR} contains unexpected top-level entries alongside the TLH pi layout (e.g. ${_runtime_unexpected_entry}); not removing to protect co-located files. If this is TLH's private runtime and you no longer need its contents, run: ${_runtime_rm_hint}; otherwise leave it"
    fi
  fi
elif [[ "${REMOVE_PI}" == "true" ]]; then
  # No private runtime at RUNTIME_DIR; fall through to legacy ~/.local/bin/pi
  # or absent-pi handling.
  if [[ -f "${HOME}/.local/bin/pi" ]]; then
    if [[ "${FORCE_INCLUDE_PI}" == "true" ]]; then
      PI_REMOVE_MODE="legacy"
      PI_UNINSTALL_DISPLAY="npm uninstall -g --ignore-scripts --prefix \"${HOME}/.local\" ${PI_PACKAGE_NAME}"
    else
      REMOVE_PI=false
      PI_SKIP_REASON="legacy ~/.local/bin/pi was not removed automatically (pass --force-include-pi to remove it). To remove manually: npm uninstall -g --ignore-scripts --prefix \"${HOME}/.local\" ${PI_PACKAGE_NAME}"
    fi
  else
    REMOVE_PI=false
    PI_SKIP_REASON="no pi installation found (neither private runtime at ${RUNTIME_DIR} nor legacy ~/.local/bin/pi)"
  fi
fi

# ── idempotency: nothing to remove ────────────────────────────────────────────

if [[ "${WRAPPER_EXISTS}" == "false" && "${AGENT_DIR_EXISTS}" == "false" && -z "${AGENT_DIR_SKIP_REASON}" && "${REMOVE_PI}" == "false" ]]; then
  herdr_app_cleanup
  if [[ "${HERDR_ACTED}" != "true" ]]; then
    say "Nothing to remove."
  fi
  print_advisory
  exit 0
fi

# ── print plan ─────────────────────────────────────────────────────────────────

log ""
log "The Last Harness uninstaller"
log "════════════════════════════"
say ""

if [[ "${DRY_RUN}" == "true" ]]; then
  say "Uninstall plan (dry run — no changes will be made):"
else
  say "Uninstall plan:"
fi

STEP=0

if [[ "${WRAPPER_EXISTS}" == "true" ]]; then
  if [[ "${WRAPPER_REMOVE}" == "true" ]]; then
    STEP=$(( STEP + 1 ))
    if [[ "${DRY_RUN}" == "true" ]]; then
      say "  ${STEP}. would run: rm -f ${WRAPPER_PATH}"
    else
      say "  ${STEP}. Remove wrapper:      ${WRAPPER_PATH}"
    fi
  else
    say "     Skip wrapper removal: ${WRAPPER_PATH}"
    say "        (${WRAPPER_SKIP_REASON})"
  fi
fi

if [[ "${AGENT_DIR_EXISTS}" == "true" ]]; then
  STEP=$(( STEP + 1 ))
  if [[ "${DRY_RUN}" == "true" ]]; then
    say "  ${STEP}. would run: rm -rf ${AGENT_DIR}"
    say "             and rmdir ${PROFILE_ROOT} if empty"
  else
    say "  ${STEP}. Remove agent dir:    ${AGENT_DIR}"
    say "             (parent ${PROFILE_ROOT} removed only if empty)"
  fi
elif [[ -n "${AGENT_DIR_SKIP_REASON}" ]]; then
  say "     Skip agent dir removal: ${AGENT_DIR}"
  say "        (${AGENT_DIR_SKIP_REASON})"
fi

if [[ "${REMOVE_PI}" == "true" ]]; then
  STEP=$(( STEP + 1 ))
  if [[ "${PI_REMOVE_MODE}" == "runtime" ]]; then
    if [[ "${DRY_RUN}" == "true" ]]; then
      say "  ${STEP}. would remove private runtime: rm -rf ${RUNTIME_DIR}"
      say "             and rmdir ${PROFILE_ROOT} if empty"
    else
      say "  ${STEP}. Remove private runtime: ${RUNTIME_DIR}"
      say "             (parent ${PROFILE_ROOT} removed only if empty)"
    fi
  else
    if [[ "${DRY_RUN}" == "true" ]]; then
      if [[ "${PI_REMOVE_MODE}" == "runtime-package" ]]; then
        say "  ${STEP}. would remove migrated TLH pi from shared runtime (npm): ${PI_UNINSTALL_DISPLAY}"
        if [[ "${_RUNTIME_PKG_JSON_REMOVE}" == "true" ]]; then
          say "             and rm -f ${RUNTIME_DIR}/lib/package.json (TLH runtime manifest)"
        fi
        if [[ "${_RUNTIME_LOCK_JSON_REMOVE}" == "true" ]]; then
          say "             and rm -f ${RUNTIME_DIR}/lib/package-lock.json (TLH runtime lock)"
        fi
      else
        say "  ${STEP}. would remove legacy pi (npm): ${PI_UNINSTALL_DISPLAY}"
      fi
    else
      if [[ "${PI_REMOVE_MODE}" == "runtime-package" ]]; then
        say "  ${STEP}. Remove migrated TLH pi from shared runtime (npm): ${PI_UNINSTALL_DISPLAY}"
        if [[ "${_RUNTIME_PKG_JSON_REMOVE}" == "true" || "${_RUNTIME_LOCK_JSON_REMOVE}" == "true" ]]; then
          say "             and TLH runtime manifest files from ${RUNTIME_DIR}/lib/"
        fi
      else
        say "  ${STEP}. Remove legacy pi (npm): ${PI_UNINSTALL_DISPLAY}"
      fi
    fi
  fi
else
  if [[ "${DRY_RUN}" == "true" ]]; then
    say "     would skip pi/runtime removal (${PI_SKIP_REASON})"
  else
    say "     Skip pi/runtime removal (${PI_SKIP_REASON})"
  fi
fi

say ""
say "Will NOT be removed:"
say "  - Normal Pi config at ~/.pi (if any)"
say "  - Repo-local .gnosis/ and .tickets/ data (per-repo, untouched)"

if [[ "${DRY_RUN}" == "true" ]]; then
  herdr_app_cleanup
  print_advisory
  if [[ -n "${AGENT_DIR_SKIP_REASON}" ]]; then
    exit 1
  fi
  exit 0
fi

# ── execute removals ───────────────────────────────────────────────────────────

# Resolve Herdr.app ownership live, before the wrapper/profile/runtime are removed.
herdr_app_cleanup

say ""

if [[ "${WRAPPER_EXISTS}" == "true" ]]; then
  if [[ "${WRAPPER_REMOVE}" == "true" ]]; then
    log "Removing wrapper: ${WRAPPER_PATH}"
    removal_run rm -f "${WRAPPER_PATH}"
  else
    warn "skipping wrapper removal for ${WRAPPER_PATH}; ${WRAPPER_SKIP_REASON}"
  fi
fi

if [[ -n "${AGENT_DIR_SKIP_REASON}" ]]; then
  warn "skipping agent dir removal for ${AGENT_DIR}; ${AGENT_DIR_SKIP_REASON}"
fi

if [[ "${AGENT_DIR_EXISTS}" == "true" ]]; then
  log "Removing agent dir: ${AGENT_DIR}"
  removal_run rm -rf "${AGENT_DIR}"
  if [[ "${VERBOSE}" == "true" ]]; then
    say "  + rmdir ${PROFILE_ROOT}"
  fi
  rmdir "${PROFILE_ROOT}" 2>/dev/null || true
fi

if [[ "${REMOVE_PI}" == "true" ]]; then
  if [[ "${PI_REMOVE_MODE}" == "runtime" ]]; then
    log "Removing private runtime: ${RUNTIME_DIR}"
    removal_run rm -rf "${RUNTIME_DIR}"
    if [[ "${VERBOSE}" == "true" ]]; then
      say "  + rmdir ${PROFILE_ROOT}"
    fi
    rmdir "${PROFILE_ROOT}" 2>/dev/null || true
  elif [[ "${PI_REMOVE_MODE}" == "runtime-package" ]]; then
    if ! command -v npm >/dev/null 2>&1; then
      warn "npm not found on PATH; migrated TLH runtime package must be removed manually."
      warn "To remove: ${PI_UNINSTALL_DISPLAY}"
    else
      log "Removing migrated TLH pi from shared runtime via npm..."
      removal_run npm uninstall -g --ignore-scripts --prefix "${RUNTIME_DIR}" "${PI_PACKAGE_NAME}"
      log "Clearing migrated TLH runtime ownership marker: ${RUNTIME_DIR}/${RUNTIME_MARKER_FILENAME}"
      removal_run rm -f "${RUNTIME_DIR}/${RUNTIME_MARKER_FILENAME}"
      if [[ "${_RUNTIME_PKG_JSON_REMOVE}" == "true" ]]; then
        log "Clearing TLH runtime manifest: ${RUNTIME_DIR}/lib/package.json"
        removal_run rm -f "${RUNTIME_DIR}/lib/package.json"
      fi
      if [[ "${_RUNTIME_LOCK_JSON_REMOVE}" == "true" ]]; then
        log "Clearing TLH runtime lock: ${RUNTIME_DIR}/lib/package-lock.json"
        removal_run rm -f "${RUNTIME_DIR}/lib/package-lock.json"
      fi
      if [[ -n "${_abandoned_runtime_lock}" ]]; then
        log "Clearing abandoned TLH install lock: ${_abandoned_runtime_lock}"
        removal_run rm -rf "${_abandoned_runtime_lock}"
      fi
    fi
  elif [[ "${PI_REMOVE_MODE}" == "legacy" ]]; then
    if ! command -v npm >/dev/null 2>&1; then
      warn "npm not found on PATH; legacy pi must be removed manually."
      warn "To remove: ${PI_UNINSTALL_DISPLAY}"
    else
      log "Removing legacy pi from ~/.local via npm..."
      removal_run npm uninstall -g --ignore-scripts --prefix "${HOME}/.local" "${PI_PACKAGE_NAME}"
    fi
  fi
fi

# ── done ───────────────────────────────────────────────────────────────────────

say ""
if [[ -n "${AGENT_DIR_SKIP_REASON}" ]]; then
  say "Done. Managed The Last Harness artifacts were removed where ownership was verified; the agent dir was preserved."
else
  say "Done. The Last Harness has been uninstalled."
fi

print_advisory

if [[ -n "${AGENT_DIR_SKIP_REASON}" ]]; then
  exit 1
fi
