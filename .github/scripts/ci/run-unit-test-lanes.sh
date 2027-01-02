#!/usr/bin/env bash
# Run the Linux CI unit suites in two concurrent lanes.
#
# The CLI and core suites keep their workers busy for most of ci.yml's test
# job; serve is in the main lane because its runtime tests came here from the
# CLI suite and the rest of its suite is arriving. Every other suite is
# smaller, or spends most of its run on a few
# files (web-shell on App.test.tsx alone), and the standalone runtime regression
# starts one runtime process at a time. The main lane runs the CLI, serve, and
# core suites; a side lane runs everything else beside them: the other
# workspaces' test:ci, the standalone regression and the scripts/tests suite.
# Together the lanes run what `npm run test:ci` runs.
#
# The side lane logs to a file that is replayed once the main lane ends: the
# two logs never interleave, and a vitest FAIL line still starts its own line
# for main-failure-signature.mjs. If the side lane is still running then,
# `tail --pid` keeps streaming its log until it exits. The replay also puts
# the side lane's failures after the main lane's: when both lanes fail,
# main-failure-signature.mjs, which titles and searches by the first failures
# in the log, names main-lane tests. The log is SIDE_LANE_LOG when the caller
# names one, so that a step killed before the replay (a timeout or a cancel)
# leaves it for a later step to print, else a temp file; either way it is
# removed once replayed.
#
# Each Vitest run applies the worker cap (VITEST_MAX_FORKS / VITEST_MAX_THREADS)
# on its own, so two lanes would run twice the cap. The side lane's Vitest runs
# take half of it, at least 1, beside the main lane's full cap. Where no cap is
# set, as on the 4-CPU hosted runners, they take 2 rather than Vitest's default
# of all CPUs but one.
#
# Usage: run-unit-test-lanes.sh [vitest args...]
# The args (ci.yml passes --shard and --retry) reach every Vitest run. Every suite runs
# even after another fails. Exits with the main lane's status, or with the side
# lane's when the main lane passed.
set -uo pipefail

# A Vitest run whose every test passed can still exit non-zero on an unhandled
# error, and on this pool the error is usually the worker->main RPC budget
# rather than anything the branch did: `Timeout calling "onTaskUpdate"` failed
# main runs 43018456551 and 43016357976 with 902 of 902 tests passing in
# packages/channels/github. The Linux lanes deliberately keep unhandled errors
# fatal (scripts/tests/unit-vitest-configs.test.ts pins that, #10438), so the
# answer is not to ignore them: re-run the workspace suites whose reports show
# no failed test and only that RPC error. A real unhandled rejection still
# fails the first time, and an RPC stall that outlives two whole runs still
# fails.
#
# Set to 0 or off to disable, for an operator who wants the first failure to
# stand. `off` is what the sibling lever in this test step uses (VITEST_RETRY),
# so both tokens are accepted and `0` keeps working.
# A non-negative integer is how many re-runs one suite gets; `off` (and `0`)
# disable it. Anything else is a configuration error rather than a silent
# fall-through to "enabled": an operator writing `false` must not have the
# failure they meant to keep laundered into a re-run.
RPC_RETRY="${QWEN_CI_RPC_RETRY:-1}"
case "$RPC_RETRY" in
  off | 0) RPC_RETRY=0 ;;
  '' | *[!0-9]*)
    echo "::error::QWEN_CI_RPC_RETRY must be a non-negative integer or 'off', got '${RPC_RETRY}'"
    exit 1
    ;;
  *) RPC_RETRY=$((10#${RPC_RETRY})) ;;
esac
# The main lane's workspaces: the CLI, serve, and core suites.
main_workspaces=('@qwen-code/qwen-code' '@qwen-code/serve' '@qwen-code/qwen-code-core')
# Self-hosted egress-proxy runners export NODE_USE_ENV_PROXY=1, causing Node 22
# to emit `[UNDICI-EHPA]` on stderr for every child process and breaking suites
# that assert exact stderr. Suppress only that experimental warning across all
# lanes while avoiding duplication on nested invocations.
raw_node_options="${NODE_OPTIONS:-}"
base_node_options="$raw_node_options"
case " ${base_node_options} " in
  *" --disable-warning=UNDICI-EHPA "*) ;;
  *) base_node_options="${base_node_options:+${base_node_options} }--disable-warning=UNDICI-EHPA" ;;
esac
# The heap cap `npm run test:ci:workspaces` gives each workspace suite. Keep
# that cap authoritative and drop preload carriers from inherited options so a
# runner's NODE_OPTIONS cannot replace the heap limit or inject preloads.
ambient_node_options=()
if [ -n "${raw_node_options}" ]; then
  read -r -a inherited_options <<< "${raw_node_options}" || true
  skip_next=false
  for option in "${inherited_options[@]}"; do
    if [ "${skip_next}" = true ]; then
      skip_next=false
      continue
    fi
    case "${option}" in
      --max-old-space-size=* | --require=* | --import=* | --loader=* | --experimental-loader=* | -r=* | --disable-warning=UNDICI-EHPA) ;;
      --max-old-space-size | --require | --import | --loader | --experimental-loader | -r) skip_next=true ;;
      -r?*) ;;
      *) ambient_node_options+=("${option}") ;;
    esac
  done
fi
workspace_node_options='--max-old-space-size=3072 --disable-warning=UNDICI-EHPA'
if ((${#ambient_node_options[@]} > 0)); then
  workspace_node_options="${ambient_node_options[*]} ${workspace_node_options}"
fi

# Half a Vitest worker cap, at least 1; 2 where the cap is unset or not a count.
half_cap() {
  case "$1" in
    '' | *[!0-9]*) echo 2 ;;
    *) echo $((10#$1 > 1 ? 10#$1 / 2 : 1)) ;;
  esac
}
side_forks="$(half_cap "${VITEST_MAX_FORKS:-}")"
side_threads="$(half_cap "${VITEST_MAX_THREADS:-}")"

# A re-run is bounded by the count in QWEN_CI_RPC_RETRY (default 1) and by
# nothing else: no time condition survives here. A late re-run can be killed by
# the test step's timeout, and when that happens the job fails with the
# first attempt's report still teed to the suite log. That is an accepted
# degradation, and it is deliberately the whole of the behaviour: the guard that
# skipped a re-run once less than half the step budget remained refused one at
# 74% of the budget, because it added the same batch-elapsed figure twice, and
# no fix was possible from inside this script — the step starts before it does
# (`chown -R`, `mktemp`, the disk sampler), so `SECONDS` here is not the step's
# clock. Making that guard correct would mean threading the step's real start in
# from ci.yml, more new surface than the one truncation it would avoid.
#
# An isolated retry uses half the lane's normal worker cap to relieve pressure
# on the Vitest coordinator. A second retry needs fresh evidence: a passing
# workspace is done, and a different failure must stand even with budget left.
retry_rpc_suite() {
  local log="$1" forks threads attempt started
  local -a result
  shift
  forks="$(half_cap "${VITEST_MAX_FORKS:-}")"
  threads="$(half_cap "${VITEST_MAX_THREADS:-}")"
  for ((attempt = 1; attempt <= RPC_RETRY; attempt++)); do
    echo "::warning::Every test passed but Vitest reported the worker RPC timeout as an unhandled error; re-running this suite (attempt ${attempt} of ${RPC_RETRY}, forks=${forks}, threads=${threads})."
    started=$SECONDS
    VITEST_MAX_FORKS="$forks" VITEST_MAX_THREADS="$threads" "$@" 2>&1 | tee "$log"
    result=("${PIPESTATUS[@]}")
    if [ "${GITHUB_JOB:-}" = test ] && [ -z "${VITEST:-}" ]; then
      echo "::notice title=CI RPC retry seconds::$((SECONDS - started))"
    fi
    [ "${result[1]}" -eq 0 ] || return 1
    if [ "${result[0]}" -eq 0 ] || [ "$attempt" -eq "$RPC_RETRY" ] ||
      ! rpc_only_failure_text "${result[0]}" < "$log"; then
      return "${result[0]}"
    fi
  done
}

# The scripts suite has one report. Workspace batches need run_lane_suites
# below to separate each workspace's evidence before starting a retry.
run_suite() {
  local log rc
  log="$(mktemp "${TMPDIR:-/tmp}/unit-lane-suite.XXXXXX")" || {
    echo "::error::Could not create a suite log under ${TMPDIR:-/tmp}."
    return 1
  }
  "$@" 2>&1 | tee "$log"
  rc="${PIPESTATUS[0]}"
  report_workspace_times "$log"
  if [ "$rc" -ne 0 ] && [ "$RPC_RETRY" -gt 0 ] &&
    rpc_only_failure_text "$rc" < "$log"; then
    retry_rpc_suite "$log" "$@"
    rc=$?
  fi
  rm -f "$log"
  return "$rc"
}

# The side lane replays its log late. Use Vitest's wall time, not log timestamps
# or JUnit's sum across parallel workers. Only copy names and numeric durations.
# run_suite reports once per workspace, and the side lane runs in a backgrounded
# subshell, so the header is gated on the summary itself: one table per step.
WORKSPACE_TIMES_HEADER='| Workspace | Vitest duration (first attempt) |'
report_workspace_times() {
  [ -n "${GITHUB_STEP_SUMMARY:-}" ] || return 0
  local rows
  rows="$(awk '
    /^> [@a-zA-Z0-9._\/-]+@[0-9][^ ]* test:ci$/ {
      name = $2
      sub(/@[^@]+$/, "", name)
      next
    }
    name && $1 == "Duration" && $2 ~ /^[0-9]+([.][0-9]+)?m?s$/ {
      printf "| `%s` | %s |\n", name, $2
      name = ""
    }
  ' "$1")"
  [ -n "$rows" ] || return 0
  {
    grep -qF "$WORKSPACE_TIMES_HEADER" "$GITHUB_STEP_SUMMARY" 2>/dev/null ||
      printf '\n%s\n| --- | ---: |\n' "$WORKSPACE_TIMES_HEADER"
    printf '%s\n' "$rows"
  } >> "$GITHUB_STEP_SUMMARY" || true
}

# Filter out unchanged workspaces whose current test signature matches a
# trusted `main` cache marker (pull_request only; never skips on push or
# merge_group, and fails closed to running all workspaces on any error).
FILTERED_WORKSPACE_ARGS=()
filter_cached_workspaces() {
  FILTERED_WORKSPACE_ARGS=("$@")
  if [ "${GITHUB_EVENT_NAME:-}" != 'pull_request' ] ||
    [ -z "${QWEN_CI_TEST_CACHE_FILE:-}" ] ||
    [ ! -f "${QWEN_CI_TEST_CACHE_FILE}" ] ||
    [ ! -f scripts/ci/workspace-test-cache.mjs ]; then
    return 0
  fi

  local -a tokens=()
  local arg
  for arg in "$@"; do
    tokens+=("${arg#--workspace=}")
  done
  if ((${#tokens[@]} == 0)); then
    return 0
  fi

  local cache_json=''
  if ! cache_json="$(node scripts/ci/workspace-test-cache.mjs filter-passed "${QWEN_CI_TEST_CACHE_FILE}" --json "${tokens[@]}" 2>/dev/null)"; then
    echo '::warning::workspace-test-cache filter-passed failed; running all workspaces.'
    return 0
  fi

  local parsed_lines=''
  if ! parsed_lines="$(
    printf '%s' "${cache_json}" | node -e '
      const raw = require("node:fs").readFileSync(0, "utf8");
      const data = JSON.parse(raw);
      if (!data || data.cacheValid !== true || !Array.isArray(data.pending) || !Array.isArray(data.skipped)) {
        process.exit(2);
      }
      for (const ws of data.skipped) console.log("SKIP\t" + ws);
      for (const ws of data.pending) console.log("RUN\t" + ws);
    ' 2>/dev/null
  )"; then
    echo '::warning::workspace-test-cache returned invalid or mismatched cache state; running all workspaces.'
    return 0
  fi

  local -a pending_args=()
  local kind ws
  while IFS=$'\t' read -r kind ws; do
    [ -n "${kind}" ] || continue
    case "${kind}" in
      SKIP)
        echo "[cache-hit] ${ws}"
        ;;
      RUN)
        pending_args+=("--workspace=${ws}")
        ;;
    esac
  done <<< "${parsed_lines}"

  FILTERED_WORKSPACE_ARGS=("${pending_args[@]+"${pending_args[@]}"}")
}

# Build a copy of `suite_args` with `--shard=...` removed for workspaces whose
# selected test files were already partitioned across shards.
NON_SHARD_SUITE_ARGS=()
compute_non_shard_suite_args() {
  NON_SHARD_SUITE_ARGS=()
  local skip_next=0 arg
  for arg in "${suite_args[@]+"${suite_args[@]}"}"; do
    if [ "${skip_next}" -eq 1 ]; then
      skip_next=0
      continue
    fi
    case "${arg}" in
      --shard=*) ;;
      --shard) skip_next=1 ;;
      *) NON_SHARD_SUITE_ARGS+=("${arg}") ;;
    esac
  done
}

# Run a lane's workspace suites in ONE npm call, exactly as before, then re-run
# only the workspaces npm names as failed when each of their reports shows no
# failed test and only the RPC error. The first attempt keeps npm's own
# batching: it runs every listed workspace even after one fails and exits with
# the LAST failing workspace's status, not the first (npm 10.9.9: workspaces
# exiting 3 then 7 give 7; reversed, 3).
#
# The retry reads npm's `workspace <name>` failure lines to learn WHICH
# workspaces failed, and each one's own report block to learn WHY. A batch log
# holds every workspace's summary, so judging the whole log — or just its last
# summary — would let one workspace's green report license another's retry.
run_lane_suites_batch() {
  local log rc failed name block block_rc
  log="$(mktemp "${TMPDIR:-/tmp}/unit-lane-suite.XXXXXX")" || {
    echo "::error::Could not create a suite log under ${TMPDIR:-/tmp}."
    return 1
  }
  npm run test:ci "$@" -- "${suite_args[@]}" 2>&1 | tee "$log"
  rc="${PIPESTATUS[0]}"
  report_workspace_times "$log"
  if [ "$rc" -eq 0 ] || [ "$RPC_RETRY" = '0' ]; then
    rm -f "$log"
    return "$rc"
  fi
  # npm prints one of these per workspace whose script exited non-zero, as
  # `npm error workspace @scope/name@1.2.3`. Strip the trailing version at the
  # LAST `@`, not the first: every workspace here is scoped, so the name itself
  # starts with one. Strip only a NUMERIC version: a workspace with no version
  # is printed as `@scope/name`, and stripping at its last `@` would empty the
  # name and quietly drop a real failure from the loop below. No such line
  # means the failure was npm's own (a bad workspace list, a missing script),
  # which no retry of a suite can fix.
  failed="$(grep -oE '^npm error workspace [^ ]+' "$log" |
    awk '{ print $4 }' | sed 's/@[0-9][^@]*$//' | sort -u)"
  if [ -z "$failed" ]; then
    rm -f "$log"
    return "$rc"
  fi
  local retryable=() unproven=0
  while IFS= read -r name; do
    # An empty name cannot be matched to a report block, so nothing proves its
    # failure was the transport. Keep the original failure instead of skipping
    # the workspace the way a `continue` would.
    if [ -z "$name" ]; then
      rm -f "$log"
      return "$rc"
    fi
    # The block from this workspace's own header to the next workspace's
    # header: its build output, its report, and nothing belonging to a
    # neighbour. `index`, not a regex: every workspace here is scoped, so the
    # name is full of characters a regex would read as syntax.
    block="$(awk -v name="$name" '
      /^> .*@[^ ]+ test:ci$/ { inside = (index($0, "> " name "@") == 1) }
      inside { print }
    ' "$log")"
    # npm exits with the LAST failing workspace's status, so the batch rc
    # describes a different workspace than the block being judged. Read this
    # workspace's own `npm error code N` out of its block: npm prints one
    # error stanza per failed script, and a workspace whose test:ci chains
    # another npm script (integrations/* run `npm run build && vitest run`)
    # carries that inner stanza first. The code that belongs to the workspace
    # is the one attached to its LAST `npm error workspace <name>` line, so
    # track the most recent code and keep the last pairing. Without any code
    # line, or without a matching workspace line, fall back to the batch
    # status (fail closed: a signal death is still >= 128).
    block_rc="$(awk -v name="$name" '
      /^npm error code [0-9]+$/ { code = $4 }
      index($0, "npm error workspace " name "@") == 1 ||
        $0 == "npm error workspace " name { candidate = code }
      END { print candidate }
    ' <<< "$block")"
    [ -n "$block_rc" ] || block_rc="$rc"
    if rpc_only_failure_text "$block_rc" <<< "$block"; then
      retryable+=("$name")
    else
      # This workspace's failure is not the transport. Its failure stands, and
      # nothing here re-runs it; the other workspaces are still judged on
      # their own evidence rather than on the batch status.
      unproven=1
    fi
  done <<< "$failed"
  if [ "${#retryable[@]}" -eq 0 ]; then
    rm -f "$log"
    return "$rc"
  fi
  local status=0 attempt
  for name in "${retryable[@]}"; do
    retry_rpc_suite "$log" npm run test:ci "--workspace=${name}" -- "${suite_args[@]}"
    attempt=$?
    if [ "$attempt" -ne 0 ] && [ "$status" -eq 0 ]; then
      status="$attempt"
    fi
  done
  rm -f "$log"
  # A workspace whose failure was not the transport was not re-run; its
  # failure is the lane's verdict even when every retry passed.
  if [ "$unproven" -eq 1 ] && [ "$status" -eq 0 ]; then
    return "$rc"
  fi
  return "$status"
}

run_lane_suites() {
  filter_cached_workspaces "$@"
  if ((${#FILTERED_WORKSPACE_ARGS[@]} == 0)); then
    return 0
  fi

  local -a pending_args=("${FILTERED_WORKSPACE_ARGS[@]}")
  if [ "${GITHUB_EVENT_NAME:-}" != 'pull_request' ] ||
    [ -z "${QWEN_CI_AFFECTED_TESTS_FILE:-}" ] ||
    [ ! -f "${QWEN_CI_AFFECTED_TESTS_FILE}" ] ||
    [ ! -f .github/scripts/ci/resolve-affected-shard.mjs ]; then
    run_lane_suites_batch "${pending_args[@]}"
    return $?
  fi

  local ws_csv='' arg token
  for arg in "${pending_args[@]}"; do
    token="${arg#--workspace=}"
    ws_csv="${ws_csv:+${ws_csv},}${token}"
  done

  local plan=''
  if ! plan="$(node .github/scripts/ci/resolve-affected-shard.mjs "${QWEN_CI_AFFECTED_TESTS_FILE}" --workspaces "${ws_csv}" -- "${suite_args[@]+"${suite_args[@]}"}" 2>/dev/null)"; then
    echo '::warning::select-affected-tests resolution failed closed; running full workspace suites.'
    run_lane_suites_batch "${pending_args[@]}"
    return $?
  fi

  compute_non_shard_suite_args

  local -a full_args=()
  local status=0 attempt=0 line
  while IFS= read -r line; do
    [ -n "${line}" ] || continue
    local -a fields=()
    IFS=$'\t' read -r -a fields <<< "${line}"
    local kind="${fields[0]:-}"
    local ws="${fields[1]:-}"
    case "${kind}" in
      SKIP_EMPTY)
        echo "[affected-tests] ${ws}: 0 affected test files (skipping)"
        ;;
      SKIP_SHARD)
        echo "[affected-tests] ${ws}: 0 of ${fields[2]:-0} selected test file(s) assigned to shard ${fields[3]:-unknown} (skipping)"
        ;;
      FULL)
        full_args+=("--workspace=${ws}")
        ;;
      SELECTED)
        local strip_shard="${fields[2]:-0}"
        local total_selected="${fields[3]:-0}"
        local -a ws_files=("${fields[@]:4}")
        if ((${#ws_files[@]} == 0)); then
          full_args+=("--workspace=${ws}")
          continue
        fi
        local -a ws_suite_args=()
        if [ "${strip_shard}" = '1' ]; then
          ws_suite_args=("${NON_SHARD_SUITE_ARGS[@]+"${NON_SHARD_SUITE_ARGS[@]}"}")
        else
          ws_suite_args=("${suite_args[@]+"${suite_args[@]}"}")
        fi
        echo "[affected-tests] ${ws}: running ${#ws_files[@]} of ${total_selected} selected test file(s)"
        run_suite npm run test:ci "--workspace=${ws}" -- "${ws_files[@]}" "${ws_suite_args[@]+"${ws_suite_args[@]}"}"
        attempt=$?
        if [ "${status}" -eq 0 ] && [ "${attempt}" -ne 0 ]; then
          status="${attempt}"
        fi
        ;;
    esac
  done <<< "${plan}"

  if ((${#full_args[@]} > 0)); then
    run_lane_suites_batch "${full_args[@]}"
    attempt=$?
    if [ "${status}" -eq 0 ] && [ "${attempt}" -ne 0 ]; then
      status="${attempt}"
    fi
  fi
  return "${status}"
}

# True only for an all-green report whose unhandled errors are all the RPC
# timeout. The release lane already grants exactly this pass on its own shards
# (.github/scripts/run-release-workspace-tests.sh, run 33713579913), and its
# evidence rules are pinned by scripts/tests/release-workflow.test.js; these
# are those rules. The count is what proves the run, not the crash header: the
# header is producer-chosen, so a pattern over headers is incomplete by
# construction (26 of this repo's 293 Error subclasses carry no Error/Exception
# suffix), while Vitest's own `Errors  N errors` needs no pattern.
#
# The two figures are sums over the whole block, so a passing tally in one
# attempt cannot cover a later one's crash. Every pattern is anchored on the
# section-line shape, and the transport is counted from the error's OWN header
# line — a column-zero `Error: [vitest-worker]: Timeout calling` — not from any
# line carrying the prefix: inside the section the message, the stack and the
# code frames are producer-controlled, so a frame that quotes the prefix could
# otherwise stand in for a second timeout and make the two figures agree. A
# test's console output is echoed at column 0 too, and neither a printed copy of
# the words nor summary-shaped fixture data may move either figure.
rpc_only_failure_text() {
  local text
  text="$(cat)"
  # A signal death (>=128) is not the transport giving up: the process was
  # killed, and whatever it printed before that says nothing about the rest.
  # Both callers already know the run failed; the lower bound says so here too,
  # so this cannot grant a retry to a status that was never a failure.
  [ "$1" -ge 1 ] || return 1
  [ "$1" -lt 128 ] || return 1
  # No summary at all: the process died before reporting (OOM, a kill, a step
  # timeout). Nothing here says the tests passed.
  grep -qE '^[[:space:]]*Tests[[:space:]]+[0-9]+ passed' <<< "$text" || return 1
  grep -qE '^[[:space:]]*(Tests|Test Files)[[:space:]]+[0-9]+ failed' <<< "$text" &&
    return 1
  grep -qE '^[[:space:]]*FAIL ' <<< "$text" && return 1
  # Every reported error must be the RPC timeout. Vitest prints the count in
  # the summary and the message once per error, so the totals have to agree;
  # a second, different unhandled error would leave them apart, and the same
  # message printed twice against one counted error leaves them apart too.
  local reported timeouts
  reported="$(awk '/^[[:space:]]*Errors[[:space:]]+[0-9]+ errors?$/ { total += $2 } END { print total + 0 }' <<< "$text")"
  [ "$reported" -ge 1 ] || return 1
  # Only the block Vitest emits for unhandled errors counts. A test's console
  # output is echoed at column 0 too, so a whole-text grep let a test that
  # prints these words move the figure in both directions: it could license a
  # retry for an unrelated unhandled error, or deny the retry a real transport
  # report had earned.
  timeouts="$(awk '
    /^[^[:alnum:]]+Unhandled Errors[^[:alnum:]]+$/ { inside = 1; next }
    inside && /^[[:space:]]*(Test Files|Tests|Errors)[[:space:]]/ { inside = 0 }
    inside && /^Error: \[vitest-worker\]: Timeout calling/ { count++ }
    END { print count + 0 }
  ' <<< "$text")"
  [ "$timeouts" -eq "$reported" ]
}

suite_args=("$@")

# The trusted base selected packages/web-shell: run its audited downstream unit
# test closure (web-shell, vscode-ide-companion, CLI manifest tests, the serve
# package's channel, HTML export and route tests, and web-shell/web-templates
# contract script tests) across both Linux shards with normal failure
# propagation and RPC retry handling.
#
# The classifier's manifest audit only sees package dependencies, so the
# closure also names the suites that reach `packages/web-shell/client/`
# sources through a relative path at runtime: the serve cross-package parity
# tests and the core repo-wide envelope consumer scan.
if [ "${QWEN_CI_WORKSPACE:-}" = 'packages/web-shell' ]; then
  rc=0
  NODE_OPTIONS="$workspace_node_options" run_lane_suites \
    --workspace=packages/web-shell \
    --workspace=packages/vscode-ide-companion || rc=$?
  NODE_OPTIONS="$workspace_node_options" run_suite \
    npm run test:ci --workspace=packages/cli -- \
    src/commands/review/lib/manifest-repository-context.committed.test.ts \
    "${suite_args[@]}"
  cli_rc=$?
  if [ "$rc" -eq 0 ] && [ "$cli_rc" -ne 0 ]; then
    rc=$cli_rc
  fi
  NODE_OPTIONS="$workspace_node_options" run_suite \
    npm run test:ci --workspace=packages/serve -- \
    src/support/commands/channel/session-scope-parity.test.ts \
    src/support/ui/utils/export/formatters/html.test.ts \
    src/routes/autofix-pr-watches.test.ts \
    src/routes/weixin-auth.test.ts \
    src/routes/workspace-settings-i18n.test.ts \
    src/routes/workspace-settings.test.ts \
    "${suite_args[@]}"
  serve_rc=$?
  if [ "$rc" -eq 0 ] && [ "$serve_rc" -ne 0 ]; then
    rc=$serve_rc
  fi
  NODE_OPTIONS="$workspace_node_options" run_suite \
    npm run test:ci --workspace=packages/core -- \
    src/managed-runtime/managed-event-envelope.test.ts \
    "${suite_args[@]}"
  core_rc=$?
  if [ "$rc" -eq 0 ] && [ "$core_rc" -ne 0 ]; then
    rc=$core_rc
  fi
  scripts_args=("${suite_args[@]}")
  if [ "${GITHUB_JOB:-}" = test ] && [ -z "${VITEST:-}" ]; then
    scripts_args+=(--reporter=default --reporter=junit --outputFile.junit=scripts/tests/junit.xml)
  fi
  NODE_OPTIONS="$base_node_options" run_suite npm run test:scripts:unit -- \
    scripts/tests/export-transcript-document-template.test.js \
    scripts/tests/transcript-css-entry-filter.test.js \
    scripts/tests/export-html-import-meta-guard.test.js \
    scripts/tests/usage-trend-retention-parity.test.ts \
    scripts/tests/web-terminal-build.test.ts \
    scripts/tests/web-shell-publish-artifacts.test.js \
    "${scripts_args[@]}"
  scripts_rc=$?
  if [ "$rc" -eq 0 ] && [ "$scripts_rc" -ne 0 ]; then
    rc=$scripts_rc
  fi
  if [ "$rc" -eq 0 ] && [ "${GITHUB_JOB:-}" = test ] && [ -z "${VITEST:-}" ]; then
    timeout 10s python3 -I scripts/ci/weekly-report.py --slow-tests ||
      echo '::warning::Could not collect slow test timings.'
  fi
  exit "$rc"
fi

# The trusted base selected one standalone package. Both shards still run,
# including the existing workspace-specific failure and RPC retry handling.
if [ -n "${QWEN_CI_WORKSPACE:-}" ]; then
  NODE_OPTIONS="$workspace_node_options" run_lane_suites "--workspace=$QWEN_CI_WORKSPACE"
  exit $?
fi

# Helper to run scripts/tests either full or filtered to product-contract tests
# when the trusted base proved no CI/workflow/scripts/manifest files changed.
run_scripts_unit_lane() {
  local -a extra_args=("$@")
  if [ "${QWEN_CI_SKIP_WORKFLOW_TESTS:-}" = '1' ] &&
    [ -f .github/scripts/ci/select-scripts-tests.mjs ]; then
    local -a selected_tests=()
    mapfile -t selected_tests < <(node .github/scripts/ci/select-scripts-tests.mjs)
    if ((${#selected_tests[@]} > 0)); then
      echo "Skipping CI/workflow meta-tests; running ${#selected_tests[@]} product-contract scripts/tests suites."
      NODE_OPTIONS="$base_node_options" VITEST_MAX_FORKS="$side_forks" VITEST_MAX_THREADS="$side_threads" \
        run_suite npm run test:scripts:unit -- "${selected_tests[@]}" "${extra_args[@]}"
      return $?
    fi
  fi
  NODE_OPTIONS="$base_node_options" VITEST_MAX_FORKS="$side_forks" VITEST_MAX_THREADS="$side_threads" \
    run_suite npm run test:scripts:unit -- "${extra_args[@]}"
}

# Run audited targeted cross-package tests passed via QWEN_CI_EXTRA_TESTS
# (comma-separated `workspace:testPath` specs). Groups files by workspace and
# fails closed on malformed specs.
run_extra_tests() {
  local raw="${QWEN_CI_EXTRA_TESTS:-}"
  [ -n "$raw" ] || return 0
  local -a entries=()
  IFS=',' read -r -a entries <<< "$raw"
  local -a ws_order=()
  local entry ws test_file seen existing
  for entry in "${entries[@]}"; do
    [ -n "$entry" ] || continue
    ws="${entry%%:*}"
    test_file="${entry#*:}"
    if [ -z "$ws" ] || [ -z "$test_file" ] || [ "$ws" = "$entry" ]; then
      echo "::error::Invalid QWEN_CI_EXTRA_TESTS entry '${entry}' (expected workspace:testPath)."
      return 1
    fi
    seen=0
    for existing in "${ws_order[@]+"${ws_order[@]}"}"; do
      if [ "$existing" = "$ws" ]; then
        seen=1
        break
      fi
    done
    if [ "$seen" -eq 0 ]; then
      ws_order+=("$ws")
    fi
  done
  local status=0 attempt
  local -a files=()
  for ws in "${ws_order[@]+"${ws_order[@]}"}"; do
    files=()
    for entry in "${entries[@]}"; do
      [ -n "$entry" ] || continue
      if [ "${entry%%:*}" = "$ws" ]; then
        files+=("${entry#*:}")
      fi
    done
    NODE_OPTIONS="$workspace_node_options" VITEST_MAX_FORKS="$side_forks" \
      VITEST_MAX_THREADS="$side_threads" \
      run_suite npm run test:ci "--workspace=${ws}" -- "${files[@]}" "${suite_args[@]}"
    attempt=$?
    if [ "$status" -eq 0 ] && [ "$attempt" -ne 0 ]; then
      status="$attempt"
    fi
  done
  return "$status"
}

# The trusted base proved no workspace unit suite is affected (for example
# integration-tests/**-only or web-shell Playwright E2E-only PRs). Run only
# any targeted extra tests and (when CI-meta files changed) scripts/tests.
if [ "${QWEN_CI_SKIP_UNIT_TESTS:-}" = '1' ]; then
  rc=0
  if [ -n "${QWEN_CI_EXTRA_TESTS:-}" ]; then
    run_extra_tests || rc=$?
  fi
  if [ "${QWEN_CI_SKIP_WORKFLOW_TESTS:-}" != '1' ]; then
    scripts_args=("${suite_args[@]}")
    if [ "${GITHUB_JOB:-}" = test ] && [ -z "${VITEST:-}" ]; then
      scripts_args+=(--reporter=default --reporter=junit --outputFile.junit=scripts/tests/junit.xml)
    fi
    NODE_OPTIONS="$base_node_options" run_suite npm run test:scripts:unit -- "${scripts_args[@]}"
    scripts_rc=$?
    if [ "$rc" -eq 0 ] && [ "$scripts_rc" -ne 0 ]; then
      rc=$scripts_rc
    fi
  fi
  exit "$rc"
fi

# The trusted base narrowed the PR to a transitive affected workspace closure
# (comma-separated workspace dirs). Split heavy workspaces across the main and
# side lanes so e.g. serve and cli run concurrently instead of serially.
if [ -n "${QWEN_CI_AFFECTED_WORKSPACES:-}" ]; then
  IFS=',' read -r -a affected_dirs <<< "${QWEN_CI_AFFECTED_WORKSPACES}"
  affected_main=()
  affected_side=()
  needs_standalone=0
  for dir in "${affected_dirs[@]}"; do
    [ -n "$dir" ] || continue
    case "$dir" in
      packages/serve)
        affected_main+=("--workspace=${dir}")
        needs_standalone=1
        ;;
      packages/core)
        affected_main+=("--workspace=${dir}")
        needs_standalone=1
        # The file graph includes Core consumers absent from manifest-based
        # cache keys. Keep both lanes eligible even on selector failure.
        if [ "${QWEN_CI_UNIT_TEST_ONLY:-}" != '1' ]; then
          QWEN_CI_TEST_CACHE_FILE=''
        fi
        ;;
      packages/cli)
        affected_side+=("--workspace=${dir}")
        needs_standalone=1
        ;;
      *)
        affected_side+=("--workspace=${dir}")
        ;;
    esac
  done
  # If nothing landed in main (e.g. cli-only or leaf-only closure), promote the
  # first side workspace so the primary lane runs with full worker capacity.
  if ((${#affected_main[@]} == 0 && ${#affected_side[@]} > 0)); then
    affected_main=("${affected_side[0]}")
    affected_side=("${affected_side[@]:1}")
  fi
  if [ "${QWEN_CI_UNIT_TEST_ONLY:-}" = '1' ]; then
    needs_standalone=0
  fi

  if [ -n "${SIDE_LANE_LOG:-}" ]; then
    side_log="$SIDE_LANE_LOG"
    if ! : > "$side_log"; then
      echo "::error::Could not create the side lane's log file ${side_log}; running no suites."
      exit 1
    fi
  elif ! side_log="$(mktemp "${TMPDIR:-/tmp}/side-lane-tests.XXXXXX")"; then
    echo "::error::Could not create the side lane's log file under ${TMPDIR:-/tmp}; running no suites."
    exit 1
  fi
  unset SIDE_LANE_LOG

  (
    side_ws_rc=0
    if ((${#affected_side[@]} > 0)); then
      NODE_OPTIONS="$workspace_node_options" VITEST_MAX_FORKS="$side_forks" \
        VITEST_MAX_THREADS="$side_threads" \
        run_lane_suites "${affected_side[@]}"
      side_ws_rc=$?
    fi
    extra_rc=0
    if [ -n "${QWEN_CI_EXTRA_TESTS:-}" ]; then
      run_extra_tests
      extra_rc=$?
    fi
    standalone_rc=0
    if [ "$needs_standalone" -eq 1 ] && [ -z "${QWEN_CI_SKIP_STANDALONE_RUNTIMES:-}" ]; then
      NODE_OPTIONS="$base_node_options" NODE_USE_ENV_PROXY=1 npm run test:standalone:runtimes:ci
      standalone_rc=$?
    fi
    scripts_rc=0
    if [ "${QWEN_CI_UNIT_TEST_ONLY:-}" != '1' ]; then
      scripts_args=("${suite_args[@]}")
      if [ "${GITHUB_JOB:-}" = test ] && [ -z "${VITEST:-}" ]; then
        scripts_args+=(--reporter=default --reporter=junit --outputFile.junit=scripts/tests/junit.xml)
      fi
      run_scripts_unit_lane "${scripts_args[@]}"
      scripts_rc=$?
    fi
    for lane_rc in "$side_ws_rc" "$extra_rc" "$standalone_rc" "$scripts_rc"; do
      if [ "$lane_rc" -ne 0 ]; then
        exit "$lane_rc"
      fi
    done
  ) > "$side_log" 2>&1 &
  side_pid=$!

  rc=0
  if ((${#affected_main[@]} > 0)); then
    NODE_OPTIONS="$workspace_node_options" run_lane_suites "${affected_main[@]}"
    rc=$?
  fi

  echo "Side lane output (affected secondary workspaces, standalone runtimes, scripts/tests):"
  tail -n +1 -f --pid="$side_pid" "$side_log"
  wait "$side_pid"
  side_rc=$?
  echo "Side lane exited with ${side_rc}."
  rm -f "$side_log"
  if [ "$rc" -eq 0 ]; then
    rc=$side_rc
  fi
  if [ "$rc" -eq 0 ] && [ "${GITHUB_JOB:-}" = test ] && [ -z "${VITEST:-}" ]; then
    timeout 10s python3 -I scripts/ci/weekly-report.py --slow-tests ||
      echo '::warning::Could not collect slow test timings.'
  fi
  exit "$rc"
fi

# Every other workspace that defines test:ci, in npm's workspace order: the
# set `npm run test:ci:workspaces` runs, minus the main lane's.
if ! workspace_scripts="$(npm pkg get scripts.test:ci --workspaces --json)" ||
  ! side_args="$(
    printf '%s' "$workspace_scripts" |
      MAIN_WORKSPACES="${main_workspaces[*]}" node -e "
        const scripts = JSON.parse(require('node:fs').readFileSync(0, 'utf8'));
        const main = process.env.MAIN_WORKSPACES.split(' ');
        for (const [name, script] of Object.entries(scripts)) {
          if (typeof script !== 'string' || main.includes(name)) {
            continue;
          }
          // mapfile reads one argument per line below.
          if (/[\s\p{Cc}]/u.test(name)) {
            console.error('A workspace name holds whitespace: ' + JSON.stringify(name));
            process.exit(1);
          }
          console.log('--workspace=' + name);
        }
      "
  )"; then
  echo '::error::Could not list the workspaces that define test:ci; the error is above.'
  exit 1
fi
if [ -z "$side_args" ]; then
  # An empty list would run the root's own test:ci, every suite again.
  echo '::error::Found no workspaces to test beside the CLI, serve, and core suites.'
  exit 1
fi
mapfile -t side_workspaces <<<"$side_args"

if [ -n "${SIDE_LANE_LOG:-}" ]; then
  side_log="$SIDE_LANE_LOG"
  if ! : > "$side_log"; then
    echo "::error::Could not create the side lane's log file ${side_log}; running no suites."
    exit 1
  fi
elif ! side_log="$(mktemp "${TMPDIR:-/tmp}/side-lane-tests.XXXXXX")"; then
  echo "::error::Could not create the side lane's log file under ${TMPDIR:-/tmp}; running no suites."
  exit 1
fi
# scripts/tests runs `npm run test:scripts:unit`, this script again: a nested
# run that inherited the caller's log would truncate the outer side lane's,
# replay it and remove it.
unset SIDE_LANE_LOG

(
  NODE_OPTIONS="$workspace_node_options" VITEST_MAX_FORKS="$side_forks" \
    VITEST_MAX_THREADS="$side_threads" \
    run_lane_suites "${side_workspaces[@]}"
  workspaces_rc=$?
  standalone_rc=0
  # A sharded run skips it on every shard but one.
  if [ -z "${QWEN_CI_SKIP_STANDALONE_RUNTIMES:-}" ]; then
    NODE_OPTIONS="$base_node_options" NODE_USE_ENV_PROXY=1 npm run test:standalone:runtimes:ci
    standalone_rc=$?
  fi
  if [ "${GITHUB_JOB:-}" = test ] && [ -z "${VITEST:-}" ]; then
    suite_args+=(--reporter=default --reporter=junit --outputFile.junit=scripts/tests/junit.xml)
  fi
  if [ "${QWEN_CI_SKIP_WORKFLOW_TESTS:-}" = '1' ]; then
    run_scripts_unit_lane "${suite_args[@]}"
    scripts_rc=$?
  else
    NODE_OPTIONS="$base_node_options" VITEST_MAX_FORKS="$side_forks" VITEST_MAX_THREADS="$side_threads" \
      run_suite npm run test:scripts:unit -- "${suite_args[@]}"
    scripts_rc=$?
  fi
  for lane_rc in "$workspaces_rc" "$standalone_rc" "$scripts_rc"; do
    if [ "$lane_rc" -ne 0 ]; then
      exit "$lane_rc"
    fi
  done
) > "$side_log" 2>&1 &
side_pid=$!

NODE_OPTIONS="$workspace_node_options" \
  run_lane_suites "${main_workspaces[@]/#/--workspace=}"
rc=$?

echo "Side lane output (other workspaces, standalone runtimes, scripts/tests):"
tail -n +1 -f --pid="$side_pid" "$side_log"
wait "$side_pid"
side_rc=$?
echo "Side lane exited with ${side_rc}."
rm -f "$side_log"
if [ "$rc" -eq 0 ]; then
  rc=$side_rc
fi
# Unit tests also invoke this script with a stub npm, inside Vitest.
if [ "$rc" -eq 0 ] && [ "${GITHUB_JOB:-}" = test ] && [ -z "${VITEST:-}" ]; then
  timeout 10s python3 -I scripts/ci/weekly-report.py --slow-tests ||
    echo '::warning::Could not collect slow test timings.'
fi
exit "$rc"
