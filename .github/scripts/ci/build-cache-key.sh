#!/usr/bin/env bash
# The base push saves under its exact tree key. GitHub's prefix restore
# otherwise takes the newest entry, which can be many commits away.
set -euo pipefail
: "${GITHUB_OUTPUT:?}" "${RUNNER_OS:?}"
family="$(node scripts/ci-build-cache.mjs family)"
key="$(QWEN_CI_KEYS_OUTPUT="$GITHUB_OUTPUT" node scripts/ci-build-cache.mjs key)"
prefix="qwen-build-v4-$RUNNER_OS-$family-"
echo "key=$prefix$key" >> "$GITHUB_OUTPUT"

# A standalone entry is already keyed by the full dependency closure.
if [[ -n "${QWEN_CI_WORKSPACE:-}" ]]; then exit 0; fi

# Keep fallback archives disjoint even if the workspace cache step times out.
: "${GITHUB_ENV:?}"
echo 'QWEN_CI_DIST_HITS=none' >> "$GITHUB_ENV"

# A different global digest invalidates every workspace. Never fall back
# beyond that boundary, including when the base fetch fails.
echo 'fallback<<EOF' >> "$GITHUB_OUTPUT"
if [[ -n "${BASE_SHA:-}" ]] &&
   git fetch --quiet --no-tags --depth=1 --filter=blob:none origin "$BASE_SHA" &&
   base="$(node scripts/ci-build-cache.mjs key --at "$BASE_SHA")"; then
  echo "$prefix$base" >> "$GITHUB_OUTPUT"
fi
printf '%s\nEOF\n' "$prefix" >> "$GITHUB_OUTPUT"
