#!/usr/bin/env bash
set -eo pipefail

group="${1:?usage: run-release-workspace-tests.sh <cli|core|web-shell|other> [shard]}"
shard="${2:-}"

validate_shard() {
  local value="$1"
  if [[ ! "${value}" =~ ^([1-9][0-9]*)/([1-9][0-9]*)$ ]]; then
    echo "::error::Invalid shard '${value}' for group '${group}' (expected <index>/<total>)." >&2
    exit 1
  fi
  if [ "${BASH_REMATCH[1]}" -gt "${BASH_REMATCH[2]}" ]; then
    echo "::error::Shard index exceeds total in '${value}' for group '${group}'." >&2
    exit 1
  fi
}

workspace_args=()
case "${group}" in
  cli)
    validate_shard "${shard}"
    workspace_args=('--workspace=@qwen-code/qwen-code' '--workspace=@qwen-code/serve')
    ;;
  core)
    validate_shard "${shard}"
    workspace_args=('--workspace=@qwen-code/qwen-code-core')
    ;;
  web-shell)
    validate_shard "${shard}"
    workspace_args=('--workspace=@qwen-code/web-shell')
    ;;
  other)
    if [ -n "${shard}" ]; then
      validate_shard "${shard}"
    fi
    metadata="$(npm pkg get scripts.test:ci --workspaces --json)"
    discovered="$(
      printf '%s' "${metadata}" | node -e '
        const fs = require("node:fs");
        const data = JSON.parse(fs.readFileSync(0, "utf8"));
        const dedicated = new Set([
          "@qwen-code/qwen-code",
          "@qwen-code/serve",
          "@qwen-code/qwen-code-core",
          "@qwen-code/web-shell",
        ]);
        const names = Object.entries(data)
          .filter(
            ([name, script]) =>
              typeof script === "string" && !dedicated.has(name),
          )
          .map(([name]) => name);
        if (names.length === 0) {
          console.error("No remaining workspace test suites were discovered");
          process.exit(1);
        }
        process.stdout.write(names.join("\n") + "\n");
      '
    )"
    while IFS= read -r ws; do
      [ -n "${ws}" ] && workspace_args+=("--workspace=${ws}")
    done <<< "${discovered}"
    ;;
  *)
    echo "::error::Unknown release workspace test group: ${group}" >&2
    exit 1
    ;;
esac

vitest_args=('--coverage.enabled=false')
if [ -n "${shard}" ]; then
  vitest_args+=("--shard=${shard}" '--passWithNoTests')
fi
if [ -n "${VITEST_RETRY}" ] && [ "${VITEST_RETRY}" != 'off' ]; then
  vitest_args+=("--retry=${VITEST_RETRY}")
fi

# `tee` so the annotation can name WHICH failure this is: a shard killed by
# Vitest's own worker RPC timing out reads identically to a real break, and this
# release lost two attempts to that (run 33713579913). The status is re-raised
# untouched either way; this script supplies `-o pipefail`, so `$?` is npm's.
log_suffix="${group}${shard:+-$shard}"
log_suffix="${log_suffix//\//-}"
log="${RUNNER_TEMP:-/tmp}/workspace-tests-${log_suffix}.log"
NODE_OPTIONS='--max-old-space-size=3072' npm run test:ci "${workspace_args[@]}" -- "${vitest_args[@]}" 2>&1 | tee "${log}" || {
  status=$?
  if grep -qE '^[[:space:]]*FAIL ' "${log}"; then
    : # A failing test names itself; an annotation adds nothing.
  elif grep -q '\[vitest-worker\]: Timeout calling' "${log}"; then
    # Vitest's worker RPC giving up says nothing about the product, and
    # --retry cannot cover it — retries re-run failing TESTS while an
    # unhandled error fails the run outright. It has now cost this release
    # three attempts (run 33713579913).
    #
    # Passed only with proof the run reached its end and that every unhandled
    # error WAS the transport. That proof is Vitest's own count rather than a
    # reading of the crash: it prints `Errors  N errors` whenever unhandled
    # errors occurred, so the guard compares that count with how many carried
    # the transport's own `[vitest-worker]: Timeout calling` message.
    # Recognising a crash by its header cannot be made to work — the header is
    # producer-chosen (26 of this repo's 293 Error subclasses have no
    # Error/Exception suffix, and four assign that bare name to err.name), so
    # any pattern over headers is incomplete by construction, while the count
    # needs no pattern.
    #
    # `--workspaces` prints one summary per workspace into one log, so the
    # `Errors` figure is a whole-file sum and a passing tally cannot cover a
    # later workspace's crash. Reaching this branch means at least one
    # transport line, so a log with no `Errors` summary at all counts 0
    # against it and the pass is refused, not granted.
    #
    # The transport figure counts only inside Vitest's own unhandled-error
    # sections, opened by the ruler-shaped `Unhandled Errors` line and closed
    # by the summary, never the whole file: a test's console output is echoed
    # at column 0 too, so a printed copy of the prefix or of the header could
    # otherwise move the count in either direction. Inside the section it
    # matches the error's OWN header line — a column-zero
    # `Error: [vitest-worker]: Timeout calling` — not every line carrying the
    # prefix: the message, stack and code frames there are producer-controlled,
    # so a frame quoting the prefix could otherwise stand in for a second
    # timeout and make `timeouts == errors` out of one error. What the pass
    # still guarantees: at least one unhandled error Vitest itself counted, and
    # every one of them being the transport. This is the same rule the CI unit
    # lane applies (.github/scripts/ci/run-unit-test-lanes.sh).
    errors=$(awk '/^[[:space:]]*Errors[[:space:]]+[0-9]+ errors?$/ { total += $2 } END { print total + 0 }' "${log}")
    timeouts=$(awk '
      /^[^[:alnum:]]+Unhandled Errors[^[:alnum:]]+$/ { inside = 1; next }
      inside && /^[[:space:]]*(Test Files|Tests|Errors)[[:space:]]/ { inside = 0 }
      inside && /^Error: \[vitest-worker\]: Timeout calling/ { count++ }
      END { print count + 0 }
    ' "${log}")
    if [ "${status}" -lt 128 ] \
      && grep -qE '^[[:space:]]*Tests[[:space:]]+[0-9]+ passed' "${log}" \
      && ! grep -qE '^[[:space:]]*(Tests|Test Files)[[:space:]]+[0-9]+ failed' "${log}" \
      && [ "${errors}" -ge 1 ] \
      && [ "${errors}" -eq "${timeouts}" ]; then
      echo "::warning title=Workspace tests passed through a Vitest transport timeout::Every test passed and all ${errors} unhandled error(s) Vitest counted were its own worker RPC timing out. Treated as a pass."
      exit 0
    fi
    echo "::warning title=Workspace tests exited ${status} on a Vitest transport timeout::A transport timeout the run cannot account for — no passing tally, a failing tally, a signal death, an unhandled error that was not the transport, or the two counts disagreeing for a reason this log does not show. The failure stands (status ${status}, ${errors} counted error(s) vs ${timeouts} transport line(s)); rerun the job."
  else
    echo "::error title=Workspace tests exited ${status} with no failing test::No FAIL line and no transport timeout in the log. Look for a Vitest Unhandled Errors section, or a worker killed before it could report."
  fi
  exit "${status}"
}
