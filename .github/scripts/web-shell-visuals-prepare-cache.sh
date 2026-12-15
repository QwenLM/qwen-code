#!/usr/bin/env bash
set -euo pipefail

dir="${1:?usage: web-shell-visuals-prepare-cache.sh <screenshots-dir>}"
outcome="${BASE_CAPTURE_OUTCOME:-}"
manifest="${dir}/manifest.txt"
rm -f -- "${manifest}"

emit_output() {
  local line="$1"
  if [ -n "${GITHUB_OUTPUT:-}" ]; then
    printf '%s\n' "${line}" >> "${GITHUB_OUTPUT}"
  else
    printf '%s\n' "${line}"
  fi
}

if [ "${outcome}" != 'success' ] && [ "${outcome}" != 'failure' ]; then
  echo "::warning::base capture did not complete (outcome=${outcome:-unknown}); skipping before-screenshot cache save."
  emit_output 'has_screenshots=false'
  exit 0
fi

shots=()
if [ -d "${dir}" ]; then
  while IFS= read -r name; do
    [ -n "${name}" ] && shots+=("${name}")
  done < <(
    find "${dir}" -maxdepth 1 -type f \( -name '*-light.png' -o -name '*-dark.png' \) -exec basename {} \; \
      | LC_ALL=C sort
  )
fi

if [ "${#shots[@]}" -eq 0 ]; then
  echo "::warning::base capture completed (outcome=${outcome}) with no screenshots in ${dir}; skipping before-screenshot cache save."
  emit_output 'has_screenshots=false'
  exit 0
fi

printf '%s\n' "${shots[@]}" > "${manifest}"
if [ "${outcome}" = 'failure' ]; then
  echo "::warning::base capture exited non-zero after producing ${#shots[@]} screenshots; caching produced baselines (unproduced views remain NEW)."
fi
emit_output 'has_screenshots=true'
