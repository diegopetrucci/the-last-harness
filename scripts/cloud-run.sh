#!/usr/bin/env bash
# Run a contributor command in a Linux container whose PID 1 doesn't reap orphans.
set -euo pipefail

if (( $# == 0 )); then
  echo 'Usage: scripts/cloud-run.sh <command> [args...]' >&2
  exit 2
fi

if ! command -v tini >/dev/null; then
  echo 'cloud-run: put Tini on PATH to reap orphaned test processes (see VALIDATING.md).' >&2
  exit 1
fi

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
node "${script_dir}/check-cloud-runner.mjs"
exec tini -s -- "$@"
