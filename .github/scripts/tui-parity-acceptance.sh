#!/usr/bin/env bash
# shellcheck disable=SC2154 # RUNNER_TEMP/GITHUB_ENV are runner-provided (invoked from tui-parity.yml).
set -euo pipefail

VITEST_FLAGS=(
  --retry=0
  --maxWorkers=1
  --minWorkers=1
  --dangerouslyIgnoreUnhandledErrors=false
)

RENDER_PRELUDE=(
  renderer-matrix.test.ts
  interactive/interactive-session-viewport.test.ts
)

RENDER_TESTS=(
  interactive/tui-migration.test.ts
  interactive/tui-dialog-bounds.test.ts
  interactive/statusline-parity.test.ts
)

INPUT_TESTS=(
  interactive/tui-input-ownership.test.ts
  interactive/tui-editor-parity.test.ts
  interactive/tui-clipboard-source.test.ts
)

RECOVERY_TESTS=(
  interactive/tui-session-recovery.test.ts
)

INTEGRATION_TESTS=(
  interactive/tui-foreground-shell.test.ts
  interactive/tui-extension-acquisition.test.ts
  interactive/tui-dual-output.test.ts
  interactive/tui-memory-manager.test.ts
)

run_three_legs() {
  local failed=0
  local leg
  for leg in node:ink bun:ink bun:opentui; do
    export QWEN_E2E_RUNTIME="${leg%%:*}"
    export QWEN_E2E_RENDERER="${leg#*:}"
    npx vitest run "$@" "${VITEST_FLAGS[@]}" || failed=1
  done
  return "$failed"
}

setup_migration_home() {
  QWEN_HOME="$(mktemp -d "${RUNNER_TEMP}/tui-migration-home.XXXXXX")"
  export QWEN_HOME
  trap 'rm -rf "$QWEN_HOME"' EXIT
}

isolate_fixture() {
  umask 077
  local fixture_root
  fixture_root="$(mktemp -d "${RUNNER_TEMP}/qwen-tui-parity.XXXXXX")"
  mkdir "$fixture_root/home" "$fixture_root/runtime"
  # shellcheck disable=SC2016
  printf '{"$version":4}\n' > "$fixture_root/system.json"
  # shellcheck disable=SC2016
  printf '{"$version":4}\n' > "$fixture_root/defaults.json"
  {
    echo "COREPACK_HOME=${COREPACK_HOME:-${XDG_CACHE_HOME:-${LOCALAPPDATA:-$HOME/.cache}}/node/corepack}"
    echo "QWEN_TUI_FIXTURE_ROOT=$fixture_root"
    echo "HOME=$fixture_root/home"
    echo "QWEN_HOME=$fixture_root/home"
    echo "QWEN_RUNTIME_DIR=$fixture_root/runtime"
    echo "QWEN_CODE_SYSTEM_SETTINGS_PATH=$fixture_root/system.json"
    echo "QWEN_CODE_SYSTEM_DEFAULTS_PATH=$fixture_root/defaults.json"
  } >> "$GITHUB_ENV"
}

mode="${1:-}"
case "$mode" in
  isolate-fixture)
    isolate_fixture
    ;;
  full)
    setup_migration_home
    cd integration-tests
    npx vitest run "${RENDER_PRELUDE[@]}" "${VITEST_FLAGS[@]}"
    run_three_legs \
      "${RENDER_TESTS[@]}" \
      "${INPUT_TESTS[@]}" \
      "${RECOVERY_TESTS[@]}" \
      "${INTEGRATION_TESTS[@]}"
    ;;
  targeted)
    setup_migration_home
    cd integration-tests
    tests=()
    if [ "${TUI_RENDER:-false}" = true ]; then
      npx vitest run "${RENDER_PRELUDE[@]}" "${VITEST_FLAGS[@]}"
      tests+=("${RENDER_TESTS[@]}")
    fi
    if [ "${TUI_INPUT:-false}" = true ]; then
      tests+=("${INPUT_TESTS[@]}")
    fi
    if [ "${TUI_RECOVERY:-false}" = true ]; then
      tests+=("${RECOVERY_TESTS[@]}")
    fi
    if [ "${TUI_INTEGRATION:-false}" = true ]; then
      tests+=("${INTEGRATION_TESTS[@]}")
    fi
    [ "${#tests[@]}" -gt 0 ]
    run_three_legs "${tests[@]}"
    ;;
  checkpoint)
    cd integration-tests
    run_three_legs interactive/tui-checkpoint-restore.test.ts
    ;;
  *)
    echo "Usage: $0 {isolate-fixture|full|targeted|checkpoint}" >&2
    exit 2
    ;;
esac
