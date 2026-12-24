#!/usr/bin/env bash

# ── Native MCP cutover smoke test ──────────────────────────────────────────────

run_native_mcp_cutover_smoke() {
  log "Running native MCP cutover smoke check..."
  local case_dir="${TMP_ROOT}/native-mcp-cutover"
  local stage_dir="${case_dir}/stage"
  local home_dir="${case_dir}/home"
  local agent_dir="${case_dir}/agent"
  local combined_file="${case_dir}/combined.log"
  mkdir -p "${stage_dir}" "${home_dir}/.config/mcp" "${agent_dir}"

  # Stage the required support files exactly as the installer lays them out, so a
  # missing manifest entry for the cutover libraries fails here.
  node --input-type=module -e '
    import { copyFileSync, mkdirSync } from "node:fs";
    import { dirname, join } from "node:path";
    import { requiredSupportFiles } from "./scripts/lib/tlh-install-support-manifest.mjs";
    const stage = process.argv[1];
    for (const file of requiredSupportFiles({ noSettings: false })) {
      const dest = join(stage, file.tempPath);
      mkdirSync(dirname(dest), { recursive: true });
      copyFileSync(file.relativePath, dest);
    }
  ' "${stage_dir}"

  printf '%s\n' '{"mcpServers":{"files":{"command":"npx","args":["-y","files-mcp"]}}}' >"${home_dir}/.config/mcp/mcp.json"
  printf '%s\n' '{"mcpServers":{"old":{"command":"old-mcp"}}}' >"${agent_dir}/mcp.json"
  printf '%s\n' '{"packages":["npm:@diegopetrucci/pi-mcp-adapter@2.36.0","npm:keep-me"]}' >"${agent_dir}/settings.json"

  HOME="${home_dir}" node "${stage_dir}/merge-settings.mjs" "${stage_dir}/settings.defaults.json" \
    --settings "${agent_dir}/settings.json" \
    --default-extensions "${stage_dir}/default-extensions.json" >"${combined_file}" 2>&1 ||
    { cat "${combined_file}" >&2; fail "staged merge-settings failed during native MCP cutover"; }

  assert_contains "${combined_file}" "Removed 1 MCP adapter package entry"
  assert_present "${agent_dir}/mcp.json"
  assert_contains "${agent_dir}/mcp.json" '"files"'
  assert_contains "${agent_dir}/mcp.json" '"old"'
  local backups=("${agent_dir}"/mcp.json.backup-*)
  [[ -e "${backups[0]}" ]] || fail "native MCP cutover did not back up mcp.json"
  assert_contains "${backups[0]}" '"old-mcp"'
  assert_contains "${agent_dir}/settings.json" '"nativeMcpCutover"'
  assert_not_contains "${agent_dir}/settings.json" 'pi-mcp-adapter'
  assert_contains "${agent_dir}/settings.json" 'npm:keep-me'
  assert_contains "${home_dir}/.config/mcp/mcp.json" '"files-mcp"'

  # tlh-defaults runs from the same staged copy during install; a missing static
  # import (e.g. native-mcp-project) fails here with ERR_MODULE_NOT_FOUND.
  node "${stage_dir}/tlh-defaults.mjs" --settings "${agent_dir}/settings.json" \
    --defaults "${stage_dir}/default-extensions.json" sources >"${combined_file}" 2>&1 ||
    { cat "${combined_file}" >&2; fail "staged tlh-defaults sources failed"; }
}
