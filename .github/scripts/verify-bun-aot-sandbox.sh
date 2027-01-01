#!/usr/bin/env bash
# JSON's $version key and the inner shell's $1 must stay literal here.
# shellcheck disable=SC2016
set -euo pipefail
if ! command -v bwrap >/dev/null 2>&1; then
  sudo apt-get update -qq
  sudo apt-get install -y --no-install-recommends bubblewrap
fi
if [ -e /proc/sys/kernel/apparmor_restrict_unprivileged_userns ]; then
  sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0
fi

cli=${1:?expected path to installed candidate}
sandbox_root=$(mktemp -d /tmp/qwen-bun-aot-sandbox.XXXXXX)
trap 'rm -rf "$sandbox_root"' EXIT

run_sandbox_smoke() {
  local backend="$1"
  local network="$2"
  echo "=== Sandbox smoke: ${backend} (network=${network}) ==="
  local case_dir="$sandbox_root/$backend"
  local workspace="$case_dir/workspace"
  local home_dir="$case_dir/home"
  local qwen_home="$home_dir/.qwen"
  local runtime_dir="$case_dir/runtime"
  local scratch_dir="$case_dir/scratch"
  mkdir -p "$workspace" "$qwen_home" "$runtime_dir" "$scratch_dir"
  printf '{"$version":4,"tools":{"executionSandbox":{"backend":"%s","filesystem":"workspace-write","network":"%s"}},"telemetry":{"enabled":false},"privacy":{"usageStatisticsEnabled":false}}\n' \
    "$backend" "$network" > "$qwen_home/settings.json"
  printf '{"$version":4}\n' > "$home_dir/system.json"
  printf '{"$version":4}\n' > "$home_dir/defaults.json"

  local verify_out
  verify_out=$(
    cd "$workspace" && env -i \
      PATH=/usr/bin:/bin \
      HOME="$home_dir" \
      QWEN_HOME="$qwen_home" \
      QWEN_RUNTIME_DIR="$runtime_dir" \
      QWEN_CODE_SYSTEM_SETTINGS_PATH="$home_dir/system.json" \
      QWEN_CODE_SYSTEM_DEFAULTS_PATH="$home_dir/defaults.json" \
      TMPDIR="$scratch_dir" \
      LANG=C.UTF-8 \
      TERM=dumb \
      CI=true \
      "$cli" sandbox --verify </dev/null
  )
  printf '%s\n' "$verify_out"
  grep -Fq "backend: ${backend} → ${backend}" <<< "$verify_out"
  grep -Fq "Confinement verified (4 checks)." <<< "$verify_out"
  if grep -q '^FAIL ' <<< "$verify_out"; then exit 1; fi

  local cmd_out
  cmd_out=$(
    cd "$workspace" && env -i \
      PATH=/usr/bin:/bin \
      HOME="$home_dir" \
      QWEN_HOME="$qwen_home" \
      QWEN_RUNTIME_DIR="$runtime_dir" \
      QWEN_CODE_SYSTEM_SETTINGS_PATH="$home_dir/system.json" \
      QWEN_CODE_SYSTEM_DEFAULTS_PATH="$home_dir/defaults.json" \
      TMPDIR="$scratch_dir" \
      LANG=C.UTF-8 \
      TERM=dumb \
      CI=true \
      "$cli" sandbox -- /bin/sh -c 'printf "%s" "$1"' sh "sandbox-${backend}-ok" </dev/null
  )
  echo "sandbox -- (${backend}) output: '$cmd_out'"
  [ "$cmd_out" = "sandbox-${backend}-ok" ]
}

run_sandbox_smoke landlock open
run_sandbox_smoke bwrap closed
