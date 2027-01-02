#!/usr/bin/env bash
# Trial-merge the pinned base-branch tip commit into a shallow PR checkout so
# every Linux CI lane builds, lints, and tests the combined tree instead of a
# stale PR head commit.
#
# Uses `git merge-tree --write-tree --merge-base=<merge_base_sha>` so the
# checkout stays at `fetch-depth: 1` (fetching only two extra depth-1 commits
# regardless of how far behind the PR branch is) and produces a deterministic
# clean merge commit identical across every job in the run.
set -euo pipefail

HEAD_SHA="${HEAD_SHA:-}"
BASE_TIP_SHA="${BASE_TIP_SHA:-}"
MERGE_BASE_SHA="${MERGE_BASE_SHA:-}"
BASE_REF="${BASE_REF:-base}"
RETRY_DELAY_SECONDS="${MERGE_BASE_TIP_RETRY_DELAY_SECONDS:-3}"

sha_re='^[0-9a-f]{40}$'
for pair in "HEAD_SHA:${HEAD_SHA}" "BASE_TIP_SHA:${BASE_TIP_SHA}" "MERGE_BASE_SHA:${MERGE_BASE_SHA}"; do
  name="${pair%%:*}"
  val="${pair#*:}"
  if [[ ! "${val}" =~ ${sha_re} ]]; then
    echo "::error::merge-base-tip: ${name} must be a 40-character lowercase hex SHA, got '${val}'."
    exit 1
  fi
done

actual_head="$(git rev-parse HEAD)"
if [[ "${actual_head}" != "${HEAD_SHA}" ]]; then
  echo "::error::merge-base-tip: expected HEAD=${HEAD_SHA}, found ${actual_head}."
  exit 1
fi

if [[ "${MERGE_BASE_SHA}" == "${BASE_TIP_SHA}" ]]; then
  echo "PR head already contains latest ${BASE_REF} (${BASE_TIP_SHA}); skipping trial merge."
  exit 0
fi

missing=()
for sha in "${MERGE_BASE_SHA}" "${BASE_TIP_SHA}"; do
  if ! git cat-file -e "${sha}^{commit}" 2>/dev/null; then
    missing+=("${sha}")
  fi
done

if ((${#missing[@]} > 0)); then
  # Deduplicate when merge_base_sha == base_tip_sha (already handled above) or
  # repeated SHAs, and retry once on transient egress hiccups before failing
  # closed so shards never silently diverge from test_build.
  fetch_ok=false
  for attempt in 1 2; do
    if git fetch --no-tags --depth=1 origin "${missing[@]}"; then
      fetch_ok=true
      break
    fi
    if ((attempt == 1)); then
      echo "::warning::merge-base-tip: git fetch failed (attempt 1/2); retrying in ${RETRY_DELAY_SECONDS}s..."
      sleep "${RETRY_DELAY_SECONDS}"
    fi
  done
  if [[ "${fetch_ok}" != true ]]; then
    echo "::error::merge-base-tip: failed to fetch pinned base commits (${missing[*]}) from origin."
    exit 1
  fi
fi

for sha in "${MERGE_BASE_SHA}" "${BASE_TIP_SHA}"; do
  if ! git cat-file -e "${sha}^{commit}" 2>/dev/null; then
    echo "::error::merge-base-tip: commit ${sha} is unavailable after fetch."
    exit 1
  fi
done

set +e
merge_out="$(git merge-tree --write-tree --name-only --messages --merge-base="${MERGE_BASE_SHA}" "${HEAD_SHA}" "${BASE_TIP_SHA}" 2>&1)"
merge_rc=$?
set -e

if ((merge_rc == 1)); then
  # Format: line 1 is tree OID, lines 2..blank are conflicted paths, remainder
  # are merge-tree diagnostic messages.
  conflicts="$(printf '%s\n' "${merge_out}" | awk 'NR == 1 { next } /^$/ { exit } { print }')"
  echo "::error::Pull request conflicts with latest ${BASE_REF} (${BASE_TIP_SHA}). Merge or rebase ${BASE_REF} and push again."
  if [[ -n "${conflicts}" ]]; then
    echo "Conflicting files:"
    printf '%s\n' "${conflicts}"
  else
    printf '%s\n' "${merge_out}"
  fi
  exit 1
elif ((merge_rc != 0)); then
  echo "::error::merge-base-tip: git merge-tree failed with exit code ${merge_rc}."
  printf '%s\n' "${merge_out}"
  exit "${merge_rc}"
fi

tree_sha="$(printf '%s\n' "${merge_out}" | head -n 1)"
if [[ ! "${tree_sha}" =~ ${sha_re} ]]; then
  echo "::error::merge-base-tip: unexpected merge-tree output (expected tree OID, got '${tree_sha}')."
  printf '%s\n' "${merge_out}"
  exit 1
fi

# Deterministic author/committer metadata guarantees every job in the workflow
# run produces the exact same synthetic merge commit SHA for the same inputs.
merge_commit="$(
  GIT_AUTHOR_NAME='Qwen Code CI' \
  GIT_AUTHOR_EMAIL='ci@qwenlm.github.io' \
  GIT_AUTHOR_DATE='1970-01-01T00:00:00Z' \
  GIT_COMMITTER_NAME='Qwen Code CI' \
  GIT_COMMITTER_EMAIL='ci@qwenlm.github.io' \
  GIT_COMMITTER_DATE='1970-01-01T00:00:00Z' \
  git commit-tree "${tree_sha}" \
    -p "${HEAD_SHA}" \
    -p "${BASE_TIP_SHA}" \
    -m "CI trial merge ${BASE_TIP_SHA} into ${HEAD_SHA}"
)"

git -c core.hooksPath=/dev/null reset --hard --quiet "${merge_commit}"

if ! git merge-base --is-ancestor "${HEAD_SHA}" HEAD ||
   ! git merge-base --is-ancestor "${BASE_TIP_SHA}" HEAD; then
  echo "::error::merge-base-tip: resulting HEAD ${merge_commit} does not contain both ${HEAD_SHA} and ${BASE_TIP_SHA}."
  exit 1
fi

if [[ -n "${GITHUB_ENV:-}" ]]; then
  # Align the workflow-size ratchet's unchanged-from-base comparison with the
  # merged base tip so main-side baseline drift is never blamed on this PR.
  echo "WORKFLOW_SIZE_BASE_SHA=${BASE_TIP_SHA}" >> "${GITHUB_ENV}"
fi

echo "Trial-merged latest ${BASE_REF} (${BASE_TIP_SHA}) into ${HEAD_SHA} -> ${merge_commit}"
