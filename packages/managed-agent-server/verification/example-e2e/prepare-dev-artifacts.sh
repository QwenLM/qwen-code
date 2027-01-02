#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
MODULE_DIR=$(CDPATH='' cd -- "${SCRIPT_DIR}/../.." && pwd)
ROOT_DIR=$(CDPATH='' cd -- "${MODULE_DIR}/../.." && pwd)
MAVEN_REPOSITORY="${MAVEN_REPO_LOCAL:-${ROOT_DIR}/.qwen/managed-agent-dev/maven}"
NODE_MODULES_DIRECTORY="${ROOT_DIR}/.qwen/managed-agent-dev/node_modules"
PNPM_STORE_DIRECTORY="${ROOT_DIR}/.qwen/managed-agent-dev/pnpm-store"
MAVEN_IMAGE=maven:3.9.11-eclipse-temurin-21
NODE_IMAGE=node:22-trixie
mkdir -p "${MAVEN_REPOSITORY}" "${NODE_MODULES_DIRECTORY}" "${PNPM_STORE_DIRECTORY}" \
  "${ROOT_DIR}/dist"

if [ -z "${EXAMPLE_E2E_REPORT_DIR:-}" ]; then
  echo "EXAMPLE_E2E_REPORT_DIR is required" >&2
  exit 2
fi
mkdir -p "${EXAMPLE_E2E_REPORT_DIR}"
BUILDER_CID="${EXAMPLE_E2E_REPORT_DIR}/builder.cid"
BUILD_LOG="${EXAMPLE_E2E_REPORT_DIR}/build.log"
SDK_JAR="${MAVEN_REPOSITORY}/com/alibaba/qwencode-sdk/0.1.0-alpha/qwencode-sdk-0.1.0-alpha.jar"
STARTER_JAR="${MAVEN_REPOSITORY}/com/alibaba/qwen-managed-agent-spring-boot-starter/0.1.0-alpha/qwen-managed-agent-spring-boot-starter-0.1.0-alpha.jar"
CLI_INPUTS=$(git -C "${ROOT_DIR}" ls-files -z packages scripts integrations \
  package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc .pnpmfile.cjs .pnpmfile.mjs \
  esbuild.config.js patches ':(exclude)packages/managed-agent-server/**' ':(exclude)packages/sdk-java/**' \
  | sort -z | xargs -0 sha256sum | sha256sum)
CLI_FINGERPRINT="${CLI_INPUTS%% *}"
CLI_STAMP="${ROOT_DIR}/.qwen/managed-agent-dev/cli-inputs.sha256"
cleanup() {
  if [ -s "${BUILDER_CID}" ]; then
    docker rm --force "$(cat "${BUILDER_CID}")" >/dev/null 2>&1 || true
  fi
  rm -f "${BUILDER_CID}"
}
trap cleanup EXIT INT TERM

run_maven() {
  rm -f "${BUILDER_CID}"
  local goal=$1
  shift
  printf '\n== %s ==\n' "${goal}" >>"${BUILD_LOG}"
  local offline=()
  if [ "${EXAMPLE_MAVEN_OFFLINE:-1}" = "1" ] && [ -f "${SDK_JAR}" ] && [ -f "${STARTER_JAR}" ]; then
    offline+=(--offline)
  fi
  time docker run --rm --cidfile "${BUILDER_CID}" \
    --user "$(id -u):$(id -g)" \
    --volume "${MAVEN_REPOSITORY}:/maven" \
    --volume "${ROOT_DIR}/packages:/repo/packages" \
    --entrypoint mvn \
    "${MAVEN_IMAGE}" \
    --batch-mode --no-transfer-progress -Dmaven.repo.local=/maven \
    -Dmaven.javadoc.skip=true "${offline[@]}" "$@" >>"${BUILD_LOG}" 2>&1
}

run_node() {
  rm -f "${BUILDER_CID}"
  printf '\n== CLI bundle ==\n' >>"${BUILD_LOG}"
  time docker run --rm --cidfile "${BUILDER_CID}" \
    --user "$(id -u):$(id -g)" \
    --volume "${NODE_MODULES_DIRECTORY}:/repo/node_modules" \
    --volume "${PNPM_STORE_DIRECTORY}:/pnpm/store" \
    --volume "${ROOT_DIR}:/repo" \
    --workdir /repo \
    --entrypoint sh \
    -e HOME=/pnpm/store/home \
    -e COREPACK_HOME=/pnpm/store/corepack \
    -e CI=true \
    -e NODE_OPTIONS=--max-old-space-size=8192 \
    -e QWEN_SKIP_PREPARE=1 \
    -e EXAMPLE_EXTENSIONS_ENABLED="${EXAMPLE_EXTENSIONS_ENABLED:-0}" \
    -e EXAMPLE_BUILD_CLI="${EXAMPLE_BUILD_CLI:-0}" \
    -e npm_config_registry="${NPM_REGISTRY:-https://registry.npmmirror.com}" \
    "${NODE_IMAGE}" -c 'if [ "${EXAMPLE_BUILD_CLI:-0}" = "1" ]; then \
      corepack pnpm install --frozen-lockfile --store-dir=/pnpm/store && \
      npm run build -- --cli-only && npm run bundle; \
    fi && \
    npx esbuild packages/managed-agent-server/verification/example-e2e/model-server.mjs \
      --bundle --platform=node --format=esm \
      --outfile=packages/managed-agent-server/verification/target/example-model.mjs && \
    npx esbuild packages/managed-agent-server/verification/example-e2e/fixtures/external-worker.mjs \
      --bundle --platform=node --format=esm \
      --outfile=packages/managed-agent-server/verification/target/external-worker.mjs && \
    npx esbuild packages/managed-agent-server/verification/example-e2e/fixtures/external-provider-proxy.mjs \
      --bundle --platform=node --format=esm \
      --outfile=packages/managed-agent-server/verification/target/external-provider-proxy.mjs && \
    bash packages/managed-agent-server/verification/example-e2e/prepare-source-archives.sh \
      /repo/packages/managed-agent-server/verification/target/example-source-archives' \
      >>"${BUILD_LOG}" 2>&1
}

if [ "${EXAMPLE_BUILD_JAVA:-0}" = "1" ] || [ ! -f "${SDK_JAR}" ]; then
  run_maven "Java SDK" -f /repo/packages/sdk-java/qwencode/pom.xml \
    -DskipTests -Dgpg.skip=true install
fi
if [ "${EXAMPLE_BUILD_JAVA:-0}" = "1" ] || [ ! -f "${STARTER_JAR}" ]; then
  run_maven "Managed Agent dependencies" -f /repo/packages/managed-agent-server/pom.xml \
    -pl :qwen-managed-agent-spring-boot-starter,:qwen-managed-agent-runtime-local,:qwen-managed-agent-runtime-external \
    -am -Dmaven.test.skip=true install
fi
run_maven "Managed Agent example" -f /repo/packages/managed-agent-server/example/pom.xml \
  -DskipTests package

if [ ! -f "${ROOT_DIR}/dist/cli.js" ] || [ ! -f "${CLI_STAMP}" ] ||
  [ "$(cat "${CLI_STAMP}")" != "${CLI_FINGERPRINT}" ]; then
  export EXAMPLE_BUILD_CLI=1
fi
run_node
if [ "${EXAMPLE_BUILD_CLI:-0}" = "1" ]; then
  printf '%s\n' "${CLI_FINGERPRINT}" >"${CLI_STAMP}"
fi

set -- "${ROOT_DIR}"/packages/managed-agent-server/example/target/qwen-managed-agent-example-*-exec.jar
if [ "$#" -ne 1 ] || [ ! -f "$1" ]; then
  echo "expected exactly one example executable jar" >&2
  exit 1
fi
printf 'EXAMPLE_JAR=%s\nEXAMPLE_SOURCE_DIRECTORY=%s\n' "$1" \
  "${ROOT_DIR}/packages/managed-agent-server/verification/target/example-source-archives" \
  >"${EXAMPLE_E2E_REPORT_DIR}/artifact.env"
printf 'artifact preparation completed\n' >>"${BUILD_LOG}"
