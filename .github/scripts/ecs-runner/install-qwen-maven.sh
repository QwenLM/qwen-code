#!/usr/bin/env bash
# Provision Apache Maven under a pool-owned prefix (default /opt/maven/3.9.11)
# on a dedicated Linux ECS GitHub Actions runner host, then verify it.
#
# Self-hosted SDK Java and managed-agent reference jobs prefer this prefix when
# its .sha512 marker matches the workflow's pinned MAVEN_SHA512, avoiding
# per-job tarball extraction and Maven Central egress rate limits (#15546).
#
# Idempotent: re-running when the pinned version and checksum marker already
# match downloads nothing and only re-verifies.
#
# Usage:
#   sudo .github/scripts/ecs-runner/install-qwen-maven.sh
#   bash .github/scripts/ecs-runner/install-qwen-maven.sh --check
# Exit: 0 = provisioned/verified, 1 = setup or verification failed, 2 = bad args.
set -euo pipefail

MAVEN_VERSION="${MAVEN_VERSION:-3.9.11}"
MAVEN_SHA512="${MAVEN_SHA512:-bcfe4fe305c962ace56ac7b5fc7a08b87d5abd8b7e89027ab251069faebee516b0ded8961445d6d91ec1985dfe30f8153268843c89aa392733d1a3ec956c9978}"
MAVEN_PREFIX_ROOT="${MAVEN_PREFIX_ROOT:-/opt/maven}"

check_only=0
for arg in "$@"; do
  case "${arg}" in
    --check)
      check_only=1
      ;;
    *)
      echo "Unknown argument: ${arg} (expected optional --check)" >&2
      exit 2
      ;;
  esac
done

if [[ ! "${MAVEN_VERSION}" =~ ^[0-9]+\.[0-9]+\.[0-9]+([.-][0-9A-Za-z]+)*$ ]]; then
  echo "Invalid MAVEN_VERSION: ${MAVEN_VERSION}" >&2
  exit 1
fi
if [[ ! "${MAVEN_SHA512}" =~ ^[0-9a-f]{128}$ ]]; then
  echo "Invalid MAVEN_SHA512: expected 128 lowercase hex characters" >&2
  exit 1
fi

dest="${MAVEN_PREFIX_ROOT}/${MAVEN_VERSION}"
# bin/mvn's classworlds launcher classpath. Its version is not derived from
# MAVEN_VERSION, so the workflow gate pins the same literal.
boot_jar="${dest}/boot/plexus-classworlds-2.9.0.jar"

verify_install() {
  local verbose="${1:-0}"
  local path mode actual version_out

  if [ -L "${dest}" ] || [ ! -d "${dest}" ]; then
    [ "${verbose}" = 1 ] && echo "Maven prefix missing or symlinked: ${dest}" >&2
    return 1
  fi
  if [ -L "${dest}/bin" ] || [ ! -d "${dest}/bin" ]; then
    [ "${verbose}" = 1 ] && echo "Maven bin directory missing or symlinked: ${dest}/bin" >&2
    return 1
  fi
  if [ -L "${dest}/bin/mvn" ] || [ ! -f "${dest}/bin/mvn" ] || [ ! -x "${dest}/bin/mvn" ]; then
    [ "${verbose}" = 1 ] && echo "Maven binary missing, symlinked, or not executable: ${dest}/bin/mvn" >&2
    return 1
  fi
  if [ -L "${dest}/lib/maven-core-${MAVEN_VERSION}.jar" ] || [ ! -f "${dest}/lib/maven-core-${MAVEN_VERSION}.jar" ]; then
    [ "${verbose}" = 1 ] && echo "Maven core jar missing or symlinked: ${dest}/lib/maven-core-${MAVEN_VERSION}.jar" >&2
    return 1
  fi
  if [ -L "${boot_jar}" ] || [ ! -f "${boot_jar}" ]; then
    [ "${verbose}" = 1 ] && echo "Maven launcher jar missing or symlinked: ${boot_jar}" >&2
    return 1
  fi
  if [ -L "${dest}/.sha512" ] || [ ! -f "${dest}/.sha512" ]; then
    [ "${verbose}" = 1 ] && echo "Maven checksum marker missing or symlinked: ${dest}/.sha512" >&2
    return 1
  fi
  actual="$(tr -d '[:space:]' < "${dest}/.sha512")"
  if [ "${actual}" != "${MAVEN_SHA512}" ]; then
    [ "${verbose}" = 1 ] && echo "Maven checksum marker mismatch at ${dest}/.sha512 (expected ${MAVEN_SHA512})" >&2
    return 1
  fi
  for path in "${dest}" "${dest}/bin" "${dest}/bin/mvn" "${dest}/lib" "${dest}/lib/maven-core-${MAVEN_VERSION}.jar" "${dest}/boot" "${boot_jar}" "${dest}/.sha512"; do
    mode="$(ls -ld -- "${path}" | awk '{print $1}')"
    case "${mode}" in
      ?????w* | ????????w*)
        [ "${verbose}" = 1 ] && echo "Refusing group/world-writable Maven path: ${path} (${mode})" >&2
        return 1
        ;;
    esac
  done
  if command -v java >/dev/null 2>&1 || [ -x "${JAVA_HOME:-}/bin/java" ]; then
    if ! version_out="$("${dest}/bin/mvn" -version 2>&1)"; then
      [ "${verbose}" = 1 ] && echo "Failed to run ${dest}/bin/mvn -version: ${version_out}" >&2
      return 1
    fi
    case "${version_out}" in
      *"Apache Maven ${MAVEN_VERSION}"*) ;;
      *)
        [ "${verbose}" = 1 ] && echo "Unexpected mvn -version output for ${dest}: ${version_out}" >&2
        return 1
        ;;
    esac
  fi
  return 0
}

if [ "${check_only}" -eq 1 ]; then
  if verify_install 1; then
    echo "Maven ${MAVEN_VERSION} is provisioned and verified at ${dest}"
    exit 0
  fi
  exit 1
fi

# Test seam: unit tests run as non-root against a temporary prefix.
# Production runs on pool hosts never set this.
if [ "${QWEN_MAVEN_INSTALL_TEST_ALLOW_NON_ROOT:-0}" != 1 ] && [ "$(id -u)" -ne 0 ]; then
  echo 'Run this installer as root (the pool hosts are provisioned as root).' >&2
  exit 1
fi

if verify_install 0; then
  echo "Maven ${MAVEN_VERSION} is already provisioned at ${dest}"
  exit 0
fi

for cmd in curl sha512sum tar; do
  if ! command -v "${cmd}" >/dev/null 2>&1; then
    echo "Required command not found: ${cmd}" >&2
    exit 1
  fi
done

if [ -L "${MAVEN_PREFIX_ROOT}" ]; then
  echo "Refusing symlinked MAVEN_PREFIX_ROOT: ${MAVEN_PREFIX_ROOT}" >&2
  exit 1
fi
mkdir -p -- "${MAVEN_PREFIX_ROOT}"
chmod 0755 -- "${MAVEN_PREFIX_ROOT}"
if [ "$(id -u)" -eq 0 ]; then
  chown root:root -- "${MAVEN_PREFIX_ROOT}"
fi

stage_root="$(mktemp -d "${MAVEN_PREFIX_ROOT}/.maven-${MAVEN_VERSION}.XXXXXX")"
cleanup() {
  rm -rf -- "${stage_root}"
}
trap cleanup EXIT

archive="${stage_root}/apache-maven-${MAVEN_VERSION}-bin.tar.gz"
verified=0

if [ -n "${MAVEN_ARCHIVE_PATH:-}" ]; then
  if [ ! -f "${MAVEN_ARCHIVE_PATH}" ]; then
    echo "Specified MAVEN_ARCHIVE_PATH does not exist: ${MAVEN_ARCHIVE_PATH}" >&2
    exit 1
  fi
  cp -- "${MAVEN_ARCHIVE_PATH}" "${archive}"
  if echo "${MAVEN_SHA512}  ${archive}" | sha512sum --check --status; then
    verified=1
  else
    echo "Checksum mismatch for ${MAVEN_ARCHIVE_PATH}" >&2
    exit 1
  fi
else
  # Prefer the Alibaba Cloud VPC intranet mirror (no public egress bandwidth),
  # then fall back to the public Aliyun mirror and Maven Central.
  if curl -fsL --connect-timeout 3 --max-time 60 \
    "http://mirrors.cloud.aliyuncs.com/maven/repository/public/org/apache/maven/apache-maven/${MAVEN_VERSION}/apache-maven-${MAVEN_VERSION}-bin.tar.gz" \
    -o "${archive}" 2>/dev/null &&
    echo "${MAVEN_SHA512}  ${archive}" | sha512sum --check --status; then
    verified=1
  else
    for base in \
      'https://maven.aliyun.com/repository/public/org/apache/maven/apache-maven' \
      'https://repo.maven.apache.org/maven2/org/apache/maven/apache-maven'; do
      if curl -fsSL --retry 2 --retry-delay 5 --retry-connrefused --retry-max-time 30 --max-time 300 \
        "${base}/${MAVEN_VERSION}/apache-maven-${MAVEN_VERSION}-bin.tar.gz" -o "${archive}" &&
        echo "${MAVEN_SHA512}  ${archive}" | sha512sum --check --status; then
        verified=1
        break
      fi
    done
  fi
fi

if [ "${verified}" -ne 1 ]; then
  echo "Failed to acquire checksum-verified Maven ${MAVEN_VERSION} archive" >&2
  exit 1
fi

mkdir -p -- "${stage_root}/unpack"
tar -xzf "${archive}" -C "${stage_root}/unpack"

staged="${stage_root}/unpack/apache-maven-${MAVEN_VERSION}"
if [ ! -x "${staged}/bin/mvn" ] || [ ! -f "${staged}/lib/maven-core-${MAVEN_VERSION}.jar" ]; then
  echo "Unexpected Maven archive layout in ${archive}" >&2
  exit 1
fi

printf '%s\n' "${MAVEN_SHA512}" > "${staged}/.sha512"
chmod -R a+rX,go-w -- "${staged}"
if [ "$(id -u)" -eq 0 ]; then
  chown -R root:root -- "${staged}"
fi

if [ -e "${dest}" ] || [ -L "${dest}" ]; then
  mv -- "${dest}" "${stage_root}/previous"
fi
if ! mv -- "${staged}" "${dest}"; then
  if [ -e "${stage_root}/previous" ] || [ -L "${stage_root}/previous" ]; then
    mv -- "${stage_root}/previous" "${dest}" || true
  fi
  echo "Failed to publish Maven ${MAVEN_VERSION} to ${dest}" >&2
  exit 1
fi

verify_install 1
echo "Provisioned Maven ${MAVEN_VERSION} at ${dest}"
