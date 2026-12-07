#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
MODULE_DIR=$(CDPATH='' cd -- "${SCRIPT_DIR}/../.." && pwd)
ROOT_DIR=$(CDPATH='' cd -- "${MODULE_DIR}/../.." && pwd)
PROJECT="qwen-ma-example-$RANDOM-$$"
REPORT_DIR="${EXAMPLE_E2E_REPORT_DIR:-${ROOT_DIR}/.qwen/e2e-tests/managed-agent-example/${PROJECT}}"
export REPO_ROOT="${ROOT_DIR}"
mkdir -p "${REPORT_DIR}"
RUNTIME_LOG="${REPORT_DIR}/runtime.log"
export EXAMPLE_E2E_REPORT_DIR="${REPORT_DIR}"
export E2E_REPORT_DIR="${REPORT_DIR}"
export EXAMPLE_COMPOSE_PROJECT="${PROJECT}"
PACKAGED_PROFILE=0
if [ "${EXAMPLE_SCENARIO:-}" = "packaged-skill-suite" ] || [ "${EXAMPLE_EXTENSIONS_ENABLED:-0}" = "1" ]; then
  PACKAGED_PROFILE=1
fi

cleanup() {
  code=$?
  trap - EXIT INT TERM
  if [ "${code}" -ne 0 ]; then
    if [ -s "${REPORT_DIR}/build.log" ]; then
      tail -n 200 "${REPORT_DIR}/build.log" >>"${RUNTIME_LOG}"
    fi
    docker compose --project-name "${PROJECT}" \
      "${COMPOSE_FILES[@]}" \
      logs --no-color >"${REPORT_DIR}/compose.log" 2>&1 || true
    tail -n 200 "${REPORT_DIR}/compose.log" >>"${RUNTIME_LOG}" 2>&1 || true
  fi
  docker compose --project-name "${PROJECT}" \
    "${COMPOSE_FILES[@]}" \
    down --volumes --remove-orphans >>"${RUNTIME_LOG}" 2>&1 || code=1
  cat "${RUNTIME_LOG}"
  exit "${code}"
}
trap cleanup EXIT INT TERM

COMPOSE_FILES=(
  --file "${MODULE_DIR}/example/compose.yaml"
  --file "${SCRIPT_DIR}/compose.development.yaml"
)
TEST_FILES=(
  "${SCRIPT_DIR}/single-session.test.mjs"
  "${SCRIPT_DIR}/skill-loading.test.mjs"
  "${SCRIPT_DIR}/agent-definition.test.mjs"
  "${SCRIPT_DIR}/harness-tools.test.mjs"
)
if [ -n "${EXAMPLE_SCENARIO:-}" ]; then
  case "${EXAMPLE_SCENARIO}" in
    single-session|skill-loading|agent-definition|harness-tools|extension-loading|packaged-skill-suite|external-files|external-shell)
      TEST_FILES=("${SCRIPT_DIR}/${EXAMPLE_SCENARIO}.test.mjs")
      ;;
    *)
      printf 'unknown example scenario: %s\n' "${EXAMPLE_SCENARIO}" >&2
      exit 2
      ;;
  esac
fi
if [ "${EXAMPLE_SCENARIO:-}" = "external-files" ]; then
  COMPOSE_FILES+=(--file "${SCRIPT_DIR}/compose.external-files.yaml")
fi
if [ "${EXAMPLE_SCENARIO:-}" = "external-shell" ]; then
  COMPOSE_FILES+=(--file "${SCRIPT_DIR}/compose.external-shell.yaml")
fi
if [ "${PACKAGED_PROFILE}" = "1" ]; then
  case "${EXAMPLE_SCENARIO:-}" in
    ''|extension-loading|packaged-skill-suite) ;;
    *)
      printf 'the package profile only supports packaged-skill-suite\n' >&2
      exit 2
      ;;
  esac
  COMPOSE_FILES+=(--file "${SCRIPT_DIR}/compose.packaged-skill-suite.yaml")
  TEST_FILES=("${SCRIPT_DIR}/packaged-skill-suite.test.mjs")
fi
BUILD_MODE=--no-build
if [ "${EXAMPLE_BUILD:-0}" = "1" ]; then
  BUILD_MODE=--build
else
  bash "${SCRIPT_DIR}/prepare-dev-artifacts.sh"
  # Written by the build step, not chosen from an older container image.
  # shellcheck source=/dev/null
  source "${REPORT_DIR}/artifact.env"
  export EXAMPLE_JAR EXAMPLE_SOURCE_DIRECTORY
fi
NPM_REGISTRY="${NPM_REGISTRY:-https://registry.npmmirror.com}" \
  docker compose --project-name "${PROJECT}" "${COMPOSE_FILES[@]}" \
  up --detach "${BUILD_MODE}" --wait

for TEST_FILE in "${TEST_FILES[@]}"; do
  NAME=$(basename "${TEST_FILE}" .test.mjs)
  SCENARIO_REPORT_DIR="${REPORT_DIR}/${NAME}"
  mkdir -p "${SCENARIO_REPORT_DIR}"
  EXAMPLE_E2E_REPORT_DIR="${SCENARIO_REPORT_DIR}" \
    E2E_REPORT_DIR="${SCENARIO_REPORT_DIR}" \
    node --test --test-timeout=240000 --test-concurrency=1 \
    --test-reporter=spec --test-reporter-destination=stdout \
    --test-reporter=junit --test-reporter-destination="${SCENARIO_REPORT_DIR}/testcase.xml" \
    "${TEST_FILE}" >>"${RUNTIME_LOG}" 2>&1
  python3 "${SCRIPT_DIR}/check-report.py" "${SCENARIO_REPORT_DIR}" >>"${RUNTIME_LOG}" 2>&1
done
