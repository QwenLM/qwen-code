#!/usr/bin/env bash
set -euo pipefail
umask 077

mode="${1:?usage: release-build-cache.sh <seed|restore> <archive-path> <expected-sha256>}"
archive_path="${2:?missing archive path}"
expected_sha256="${3:-}"

cache_dir="${RELEASE_BUILD_CACHE_DIR:-${HOME}/.cache/qwen-code/release-builds}"
artifact_name="${RELEASE_BUILD_ARTIFACT_NAME:-release-quality-build}"
max_entries="${RELEASE_BUILD_CACHE_MAX_ENTRIES:-4}"
max_age_minutes="${RELEASE_BUILD_CACHE_MAX_AGE_MINUTES:-4320}"
lock_wait_seconds="${RELEASE_BUILD_CACHE_LOCK_WAIT_SECONDS:-300}"
download_timeout_seconds="${RELEASE_BUILD_CACHE_DOWNLOAD_TIMEOUT_SECONDS:-300}"

compute_sha256_file() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  else
    shasum -a 256 "$1" | awk '{print $1}'
  fi
}

emit_cache_hit() {
  if [[ -n "${GITHUB_OUTPUT:-}" ]]; then
    printf 'cache_hit=%s\n' "$1" >> "${GITHUB_OUTPUT}"
  fi
}

is_valid_sha256() {
  [[ "$1" =~ ^[0-9a-f]{64}$ ]]
}

ensure_safe_cache_dir() {
  if [[ -L "${cache_dir}" ]]; then
    echo "::warning::Refusing to use symlinked release build cache directory: ${cache_dir}"
    return 1
  fi
  mkdir -p "${cache_dir}"
  if [[ -L "${cache_dir}" || ! -d "${cache_dir}" ]]; then
    echo "::warning::Release build cache path is not a regular directory: ${cache_dir}"
    return 1
  fi
}

is_verified_file() {
  local path="$1"
  local expected="$2"
  [[ -f "${path}" && ! -L "${path}" ]] || return 1
  local actual
  actual="$(compute_sha256_file "${path}" 2>/dev/null || true)"
  [[ "${actual}" == "${expected}" ]]
}

stage_archive() {
  local src="$1"
  local dst="$2"
  mkdir -p "$(dirname -- "${dst}")"
  if [[ -L "${dst}" ]]; then
    rm -f -- "${dst}"
  fi
  ln -f -- "${src}" "${dst}" 2>/dev/null || cp -f -- "${src}" "${dst}"
}

sweep_cache() {
  local keep_sha="$1"
  local keep_archive="${keep_sha}.tar.xz"
  local keep_lock="${keep_sha}.lock"

  # Remove stale temp files and expired archives/locks without touching the
  # active digest or its lock inode.
  find "${cache_dir}" -maxdepth 1 -type f -name '.tmp.*' -mmin +60 -delete 2>/dev/null || true
  while IFS= read -r -d '' entry; do
    local base
    base="$(basename -- "${entry}")"
    if [[ "${base}" == "${keep_archive}" || "${base}" == "${keep_lock}" ]]; then
      continue
    fi
    rm -f -- "${entry}" 2>/dev/null || true
  done < <(
    find "${cache_dir}" -maxdepth 1 -type f \( -name '*.tar.xz' -o -name '*.lock' \) \
      -mmin "+${max_age_minutes}" -print0 2>/dev/null || true
  )

  # Cap total retained archives by newest mtime while keeping keep_archive.
  local -a archives=()
  while IFS= read -r line; do
    [[ -n "${line}" ]] && archives+=("${line}")
  done < <(
    ls -1t "${cache_dir}"/*.tar.xz 2>/dev/null || true
  )

  local other_limit=$((max_entries > 1 ? max_entries - 1 : 0))
  local kept_others=0
  local file
  if (( ${#archives[@]} > 0 )); then
    for file in "${archives[@]}"; do
      local base
      base="$(basename -- "${file}")"
      if [[ "${base}" == "${keep_archive}" ]]; then
        continue
      fi
      if (( kept_others < other_limit )); then
        kept_others=$((kept_others + 1))
      else
        rm -f -- "${file}" 2>/dev/null || true
      fi
    done
  fi
}

commit_to_cache() {
  local src="$1"
  local expected="$2"
  local target="${cache_dir}/${expected}.tar.xz"

  if ! is_verified_file "${src}" "${expected}"; then
    echo "::warning::Refusing to cache release build archive with unexpected SHA-256 (expected ${expected})."
    return 1
  fi
  if [[ -L "${target}" ]]; then
    echo "::warning::Refusing to overwrite symlinked cache entry: ${target}"
    return 1
  fi
  if is_verified_file "${target}" "${expected}"; then
    touch -- "${target}" 2>/dev/null || true
    sweep_cache "${expected}"
    return 0
  fi

  local tmp_file="${cache_dir}/.tmp.${expected}.$$.${RANDOM}"
  if ! cp -f -- "${src}" "${tmp_file}"; then
    rm -f -- "${tmp_file}" 2>/dev/null || true
    return 1
  fi
  if ! is_verified_file "${tmp_file}" "${expected}"; then
    rm -f -- "${tmp_file}" 2>/dev/null || true
    echo "::warning::Copied release build cache temp file failed SHA-256 verification."
    return 1
  fi
  if ! mv -f -- "${tmp_file}" "${target}"; then
    rm -f -- "${tmp_file}" 2>/dev/null || true
    echo "::warning::Failed to atomically move release build cache temp file into place."
    return 1
  fi
  touch -- "${target}" 2>/dev/null || true
  sweep_cache "${expected}"
  return 0
}

run_gh_download() {
  local dl_dir="$1"
  local -a cmd=(
    gh run download "${GITHUB_RUN_ID}"
    --repo "${GITHUB_REPOSITORY}"
    --name "${artifact_name}"
    --dir "${dl_dir}"
  )
  if command -v timeout >/dev/null 2>&1; then
    timeout "${download_timeout_seconds}" "${cmd[@]}"
  else
    "${cmd[@]}"
  fi
}

case "${mode}" in
  seed)
    if ! is_valid_sha256 "${expected_sha256}"; then
      echo "::warning::Skipping host-local release build cache seed: missing or malformed SHA-256."
      exit 0
    fi
    if ! ensure_safe_cache_dir; then
      exit 0
    fi
    if commit_to_cache "${archive_path}" "${expected_sha256}"; then
      echo "Seeded host-local release build cache: ${cache_dir}/${expected_sha256}.tar.xz"
    fi
    exit 0
    ;;

  restore)
    if ! is_valid_sha256 "${expected_sha256}"; then
      echo "Skipping host-local release build cache restore: missing or malformed SHA-256."
      emit_cache_hit 'false'
      exit 0
    fi
    if ! ensure_safe_cache_dir; then
      emit_cache_hit 'false'
      exit 0
    fi

    target="${cache_dir}/${expected_sha256}.tar.xz"
    lock_file="${cache_dir}/${expected_sha256}.lock"

    # Fast path: atomic rename makes a verified cache entry readable without locking.
    if is_verified_file "${target}" "${expected_sha256}"; then
      touch -- "${target}" 2>/dev/null || true
      sweep_cache "${expected_sha256}"
      if stage_archive "${target}" "${archive_path}"; then
        echo "Host-local release build cache HIT (fast path): ${target}"
        emit_cache_hit 'true'
        exit 0
      fi
      rm -f -- "${archive_path}" 2>/dev/null || true
      echo "::warning::Failed to stage cached release build archive; falling back to actions/download-artifact."
      emit_cache_hit 'false'
      exit 0
    fi

    if [[ -L "${lock_file}" ]]; then
      echo "::warning::Refusing symlinked release build cache lock: ${lock_file}"
      emit_cache_hit 'false'
      exit 0
    fi

    # Serialize same-host downloads so concurrent runners fetch the artifact once.
    if ! command -v flock >/dev/null 2>&1 \
      || ! command -v gh >/dev/null 2>&1 \
      || [[ -z "${GH_TOKEN:-}" || -z "${GITHUB_REPOSITORY:-}" || -z "${GITHUB_RUN_ID:-}" ]]; then
      echo "Host-local release build cache MISS (falling back to actions/download-artifact)."
      emit_cache_hit 'false'
      exit 0
    fi

    if ! { exec 9>"${lock_file}"; } 2>/dev/null; then
      echo "::warning::Unable to open host-local release build cache lock (${lock_file}); falling back to actions/download-artifact."
      emit_cache_hit 'false'
      exit 0
    fi
    if ! flock -w "${lock_wait_seconds}" 9; then
      echo "::warning::Timed out waiting for host-local release build cache lock; falling back to actions/download-artifact."
      emit_cache_hit 'false'
      exit 0
    fi

    # Re-check after acquiring the lock in case a sibling runner just populated it.
    if is_verified_file "${target}" "${expected_sha256}"; then
      touch -- "${target}" 2>/dev/null || true
      if stage_archive "${target}" "${archive_path}"; then
        echo "Host-local release build cache HIT (after lock): ${target}"
        emit_cache_hit 'true'
        exit 0
      fi
      rm -f -- "${archive_path}" 2>/dev/null || true
      echo "::warning::Failed to stage cached release build archive after lock; falling back to actions/download-artifact."
      emit_cache_hit 'false'
      exit 0
    fi

    # Clear any corrupt non-symlink entry before downloading fresh bytes.
    if [[ -f "${target}" && ! -L "${target}" ]]; then
      echo "::warning::Removing corrupt host-local release build cache entry: ${target}"
      rm -f -- "${target}"
    fi

    dl_dir="$(mktemp -d "${RUNNER_TEMP:-/tmp}/release-build-dl.XXXXXX")"
    trap 'rm -rf -- "${dl_dir}"' EXIT

    echo "Host-local release build cache MISS; downloading ${artifact_name} under host lock."
    if ! run_gh_download "${dl_dir}"; then
      echo "::warning::gh run download failed for ${artifact_name}; falling back to actions/download-artifact."
      emit_cache_hit 'false'
      exit 0
    fi

    downloaded="${dl_dir}/$(basename -- "${archive_path}")"
    if [[ ! -f "${downloaded}" ]]; then
      downloaded="$(find "${dl_dir}" -maxdepth 2 -type f -name '*.tar.xz' -print -quit 2>/dev/null || true)"
    fi

    if [[ -z "${downloaded}" ]] || ! commit_to_cache "${downloaded}" "${expected_sha256}"; then
      echo "::warning::Downloaded ${artifact_name} failed SHA-256 verification; falling back to actions/download-artifact."
      emit_cache_hit 'false'
      exit 0
    fi

    if ! stage_archive "${target}" "${archive_path}"; then
      rm -f -- "${archive_path}" 2>/dev/null || true
      echo "::warning::Failed to stage newly cached release build archive; falling back to actions/download-artifact."
      emit_cache_hit 'false'
      exit 0
    fi
    echo "Host-local release build cache POPULATED: ${target}"
    emit_cache_hit 'true'
    exit 0
    ;;

  *)
    echo "::error::Unknown release-build-cache.sh mode: ${mode}" >&2
    exit 1
    ;;
esac
