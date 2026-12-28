# CI and Release Variables

Several knobs of the CI and release pipelines are exposed as GitHub Actions
repository variables (the `vars.*` context) so operators can retune them
without opening a pull request. This page lists the variables that affect test
execution in `.github/workflows/ci.yml` and `.github/workflows/release.yml`,
together with their defaults and where each one applies.

## Setting a variable

Repository maintainers set these under **Settings → Secrets and variables →
Actions → Variables**. An unset (or empty) variable uses the fallback in the
workflow expression. The worker cap applies only on reserved runners, even when
its variable is set.

The workflow files are the source of truth for these levers, and the test
suites pin the workflow expressions byte-for-byte:
`scripts/tests/package-scripts.test.js` pins the shared worker-cap
expression in `release.yml` (`QWEN_CI_VITEST_MAX_WORKERS` with the
`ecs-qwen-` guard), `scripts/tests/no-ak-integration-ci.test.js` pins the
worker-cap expression in `ci.yml`, and
`scripts/tests/release-workflow.test.js` pins the `release.yml` retry and
workspace-test timeout expressions. `scripts/tests/package-scripts.test.js`
also checks the documented defaults and workflow locations against both
workflows. Because this guard runs on the full-profile CI lane
(`test:scripts`) rather than on docs-only checks, verify edits confined to this
page locally before opening a pull request with `npm run test:scripts` (or
`npx vitest run --config ./scripts/tests/vitest.config.ts scripts/tests/package-scripts.test.js`).
If the docs and the workflows ever disagree, trust the workflows and update
this page in the same change.

## Variables

| Variable                                 | Default | Used in                 | Controls                                                                                          |
| ---------------------------------------- | ------- | ----------------------- | ------------------------------------------------------------------------------------------------- |
| `QWEN_CI_VITEST_RETRY`                   | `2`     | `ci.yml`                | Retry count for the main CI workspace and script test step                                        |
| `QWEN_CI_HOST_LOAD_MAX_RATIO`            | `2.0`   | `ci.yml`                | Load-per-CPU ceiling at or above which a self-hosted Linux host is refused before the unit suites |
| `QWEN_CI_RPC_RETRY`                      | `1`     | `ci.yml`                | Re-runs of an all-green workspace suite that failed only on Vitest's worker RPC timeout           |
| `QWEN_RELEASE_VITEST_RETRY`              | `2`     | `release.yml`           | Retry count for the release workspace test shards                                                 |
| `QWEN_RELEASE_WORKSPACE_TIMEOUT_MINUTES` | `45`    | `release.yml`           | Job timeout of each release workspace test shard                                                  |
| `QWEN_CI_VITEST_MAX_WORKERS`             | `4`     | `ci.yml`, `release.yml` | Worker cap for main CI unit tests and release workspace/quality tests on reserved runners         |
| `QWEN_RELEASE_INTEGRATION_MAX_FORKS`     | `2`     | `release.yml`           | Max Vitest forks for the release no-sandbox and Docker integration jobs                           |

### Retry counts

`QWEN_CI_VITEST_RETRY` and `QWEN_RELEASE_VITEST_RETRY` are passed to Vitest as
`--retry=<n>` in the main CI test step (every workspace's `test:ci`, which
that step runs in two concurrent lanes, and `npm run test:scripts:unit`) and on
the release lane
(`npm run test:release:workspaces`) respectively. The two lanes have separate
variables so they can be tuned independently.

Vitest reruns failing tests within the same run. This can help with intermittent
contention, but a failure that recovers within the retry budget greens the
check and is not recorded as a failure by the flaky-rerun tracker. Keep the
budget modest instead of using retries to paper over a flaky suite. Both
variables also accept the literal value `off`, which omits
the `--retry` flag entirely instead of passing `--retry=0` (a command-line
`--retry=0` outranks a workspace's own Vitest config and would disable a
deliberate retry policy).

### Worker RPC timeouts on a contended host

`QWEN_CI_RPC_RETRY` is a different lever from `--retry`: it re-runs a whole
workspace suite, and only when that suite's own report shows no failed test and
Vitest's worker-to-main RPC budget (`Timeout calling "onTaskUpdate"`) was the
only unhandled error. On this pool that shape is host contention rather than a
regression — main runs 43018456551 and 43016357976 both went red with 902 of 902
tests passing in `packages/channels/github`. The first attempt keeps npm's own
batched call. Each eligible workspace retries alone with half the lane's
worker cap (rounded down, minimum one, fallback two if unset). The scripts
suite uses the same rule. With a retry count above one, each new attempt
requires fresh timeout evidence from the preceding attempt. A suite stops
on success or any other failure, even if a different suite still needs a retry.

The release lane already grants this same pass on its own shards
(`.github/scripts/run-release-workspace-tests.sh`), and the evidence rules are
the ones `scripts/tests/release-workflow.test.js` pins there: the run must have
reached a passing tally, it must not have been killed by a signal, and Vitest's
own count of unhandled errors must equal how many transport timeouts the report
contains. A count, not the crash header — the header is producer-chosen, so any
pattern over headers is incomplete. The `Errors` figure is a sum over the whole
report, while the transport figure counts only inside Vitest's `Unhandled
Errors` sections — a test's console output is echoed at column 0 too, so a
printed copy must not move it — and inside those sections it matches the error's
own header line (a column-zero `Error: [vitest-worker]: Timeout calling`), never
a message, stack or code frame that merely quotes the prefix. One attempt's
green tally therefore cannot cover a later attempt's crash.

The Linux lanes deliberately keep unhandled errors fatal
(`scripts/tests/unit-vitest-configs.test.ts`, #10438), so this does not ignore
them: any failed test, any second unhandled error, or a process that died before
reporting declines the retry. A stall that outlives both attempts still fails.
Set `0` to make the first failure stand.

**The count is the only bound.** A re-run has no time condition: an earlier
revision of this lane skipped a re-run once less than half the test step's
budget remained, and that guard was removed rather than repaired. It refused a
re-run at 74% of the budget because it added the batch's elapsed time twice, and
a correct version is not available from inside the lane script — the step starts
before the script does (`chown -R`, `mktemp`, the disk sampler), so the script's
own `SECONDS` is not the step's clock, and passing the step's start in from the
workflow would be more new surface than the one truncation it would avoid. The
accepted cost: a re-run issued late enough can be killed by the step's
`timeout-minutes: 60`. When that happens the job fails and the first attempt's
log is still there, because the first attempt is teed to a file — a truncation
that keeps the evidence, rather than a refusal that throws away a retry while a
quarter of the budget is unused.

### What the unit-test step's cap is priced against

The Linux unit-test step has a **60-minute** cap within its **75-minute** job.
On 2026-12-25, [one main shard](https://github.com/QwenLM/qwen-code/actions/runs/51747409153/job/159977718473)
completed the step in 54 min 58 s. In another main run, [one shard passed in 51 min 54 s](https://github.com/QwenLM/qwen-code/actions/runs/51757197448/job/160007601732)
and [its sibling timed out at 55 minutes during the core suite](https://github.com/QwenLM/qwen-code/actions/runs/51757197448/job/160007601747).
The additional five minutes give slow shards more time to finish and leave
15 minutes in the job budget for setup and diagnostics.

The step runs two concurrent lanes and **blocks on both**: the main lane runs
`@qwen-code/qwen-code`, `@qwen-code/serve` and `@qwen-code/qwen-code-core` one
after the other (`run-unit-test-lanes.sh:65`), while a side lane runs every
other workspace, `scripts/tests`, and — on shard 1 only —
`npm run test:standalone:runtimes:ci`. The step then waits for the side lane
(`tail --pid` then `wait "$side_pid"`, `:359-360`), so its wall clock is
`max(main lane, side lane)` plus the step's own setup, inter-leg and teardown
overhead, **not** the main lane alone.

Current shape, measured on `a95c13c2b4e` (jobs `148780887265` and
`148780887224`, three-leg main lane, both shards, `pull_request` with coverage
off):

| Shard | CLI leg | serve leg | core leg | Main lane | Step wall clock |
| ----- | ------- | --------- | -------- | --------- | --------------- |
| 1/2   | 968.9s  | 12.6s     | 404.7s   | 23.1 min  | 23 min 19 s     |
| 2/2   | 1137.8s | 1.4s      | 382.1s   | 25.4 min  | 25 min 33 s     |

On that head neither side lane outlasted the main lane's return by more than a
second: the replay of the side log and its `Side lane exited with 0.` line are
0.9 s apart on shard 1 and 0.6 s on shard 2, and `tail --pid` only keeps waiting
for a process that is still alive. The step clock was therefore the main lane
plus 12.7 s / 11.9 s of non-leg time, and only about 1.3 s of that is pre-lane
setup on either shard — the rest is the gaps between legs (about 7.1 s / 6.4 s)
and the post-lane replay and wait (4.3 s on both). That is an observation on
one head, not a bound: a shard-1 side lane carrying the standalone regression
can outlast the main lane, and the table below never recorded the side lane at
all.

The two healthy shard-2/2 `pull_request` rows being compared here —
`de66bf803a8` in the table below and `a95c13c2b4e` above — are both coverage-off
runs about 18.5 hours apart (`05:40Z` on 2026-12-09 vs `00:13Z` on 2026-12-10).
`de66bf803a8` ran the CLI leg in 1653 s across 824 files on `ecs-qwen-hz8-18`;
`a95c13c2b4e` ran it in 1137.8 s across 821 files on `ecs-qwen-hz10-11`. The
suite size is essentially unchanged, so a re-shard does not explain the 515 s
gap. The two runs differ in host and in tree, and this pair does not isolate
which accounts for it. The older run had two main-lane legs and the newer three,
yet the newer is cheaper — so leg count alone does not explain the cost either.

**Neither healthy shard-2/2 `pull_request` run sets the floor or the cap.** The
`>= 41 + 10` floor in `scripts/tests/ci-platform-lanes.test.js` is anchored to the
coverage-bearing `push` lane — `fd77fae7a92` at 41.1 min, the most expensive
healthy run measured here — requiring at least ten minutes above its 41-minute
integer floor. The previous 55-minute cap left **13.9 min** above 41.1 min.
That anchor predates `serve` joining the lane. The next two tables record
measurements on a healthy host and on contended hosts. The previous cap covered
both events because contended runs
breached 45 on both, including row 4's coverage-off `pull_request` run
(`43be0fb3a4f`). The two healthy shard-2/2 `pull_request` rows (25.4 min and
34.5 min; shard 1/2 was faster at 23.1 min) are neither the floor's anchor nor a
reason to leave `pull_request` at 45.

**Current shape on a healthy host.** The three-leg lane was measured as well:
one coverage-bearing `push` run from 2026-12-10, on shard 2/2, whose five-minute
load ratio stayed below 1.0 for the whole step — peak 0.95, never at or above 1.0
in any of its 229 samples, and at most 28 concurrent test processes on the host:

| Run           | Commit        | Job            | Host              | Entry ratio | Peak 5-min ratio | CLI leg  | serve leg | core leg | Main lane | Step wall clock |
| ------------- | ------------- | -------------- | ----------------- | ----------- | ---------------- | -------- | --------- | -------- | --------- | --------------- |
| `48544931297` | `50ba252ebef` | `149153409692` | `ecs-qwen-hz7-13` | 0.76        | 0.95             | 1681.00s | 2.15s     | 546.16s  | 37.2 min  | 37 min 53 s     |

Same suite shape as the contended rows below (821 CLI files, 12 serve, 556 core),
zero failed tests in this step and zero `##[error]` lines. At 37 min 53 s
(37.9 min) the sampled healthy lane finished **17.1 min** below the previous
55-minute cap. The 41.1 min measurement remains the conservative anchor for
the floor.

**Current shape under contention.** The four contended samples in the historical
table below were killed at 45 and never reported a full lane cost, so that table
carries only a breach. These three coverage-bearing `push` runs from 2026-12-10,
all on shard 2/2 with the same suite shape, completed with zero failed tests in
these steps and zero `##[error]` lines, so the record now carries whole-lane
contended costs:

| Run           | Commit        | Job            | Host               | Entry ratio | Peak 5-min ratio | Peak host tests | CLI leg  | serve leg | core leg | Main lane | Step wall clock |
| ------------- | ------------- | -------------- | ------------------ | ----------- | ---------------- | --------------- | -------- | --------- | -------- | --------- | --------------- |
| `48532197888` | `c2c60ec7ed2` | `149107617941` | `ecs-qwen-hz18-13` | 0.44        | 1.66             | 99              | 2141.99s | 3.53s     | 660.49s  | 46.8 min  | 47 min 29 s     |
| `48532042537` | `885513cbd40` | `149106267712` | `ecs-qwen-hz7-6`   | 0.38        | 1.71             | 84              | 2040.21s | 3.62s     | 689.8s   | 45.6 min  | 46 min 19 s     |
| `48532221160` | `5b66ec89812` | `149108661747` | `ecs-qwen-hz11-7`  | 0.47        | 1.37             | 59              | 1962.71s | 2.41s     | 707.33s  | 44.5 min  | 45 min 17 s     |

**The admission ratio is an entry-time sample, not a bound on the run.** All
three were admitted well under the `2.0` ceiling (0.38–0.47 on 64 CPUs), yet load
rose during the step to peak five-minute ratios of 1.37–1.71 with up to 99
concurrent host test processes — contended, not healthy. No sample reached 2.0 on
the five-minute measure the gate uses. The first two runs' shard 1/2 failed on
`main`'s then-inherited `ts-file-size-ratchet` red; the shard 2/2 steps measured
here passed, and the third run passed outright. The dearest of them, 47 min 29 s
(47.5 min), fit under the previous 55-minute cap with **7.5 min** to spare.

Why 45 was too low — six samples from 2026-12-09, when the main lane still had
**two** legs (`serve` joined it later in #19554), all on shard 2/2:

| Run                       | Event        | Coverage | CLI leg | core leg | Main lane | Outcome                                        |
| ------------------------- | ------------ | -------- | ------- | -------- | --------- | ---------------------------------------------- |
| `de66bf803a8`             | pull_request | off      | 1653s   | 416s     | 34.5 min  | passed                                         |
| `fd77fae7a92`             | push         | on       | 1818s   | 649s     | 41.1 min  | passed, under 4 min spare                      |
| `2efb2f55276`             | push         | on       | 2082s   | killed   | > 45 min  | step timeout, 0 assertion failures             |
| `43be0fb3a4f` (attempt 1) | pull_request | off      | 2088s   | killed   | > 45 min  | step timeout; attempt 2 on another host passed |
| `7cc8cdb7f70`             | push         | on       | 2053.8s | killed   | > 45 min  | step timeout, 0 assertion failures             |
| `4b2730ee879`             | push         | on       | 2213.1s | killed   | > 45 min  | step timeout, 0 assertion failures             |

The last two rows are runs `48267801289` and `48271296421` — the pair
`.github/workflows/ci.yml`'s rationale names as hitting the 45-minute cap, so
the record and the comment cite the same evidence. On row 3 (`2efb2f55276`, job
`148066584892`), 19 tests in `keychain-token-storage.test.ts` printed `ENOENT`
on Vitest's SSR cache under `$TMPDIR` at `06:06:50Z` — 13.8 s past the 45-minute
mark (`05:21:36Z` → `06:06:36Z`) and 1.2 s before the runner's timeout error —
when timeout teardown removed `/var/tmp/qwen-ci-BNHzlC` (the step registers
`trap 'rm -rf "$TMPDIR" 2>/dev/null || true' EXIT`, and `DFSAMPLE 06:06:51`
shows `space[] inodes[]`). Zero assertion failures occurred across all four
killed runs; the other three had zero failed tests in per-file output as well.

Three things follow, and all three matter to anyone re-pricing this cap:

- **Coverage is not the only route to the tail.** The fourth row had
  `QWEN_CI_COVERAGE` empty. Host contention alone breached the old 45-minute
  cap on a pull_request run, so an event split (higher on push, 45 on
  pull_request) would leave the cheaper event exposed.
- **The measured factor belongs to the CLI leg only and does not compose.**
  The contended CLI samples are +13.0% (2053.8 vs 1818), +14.5% (2082 vs 1818)
  and +21.7% (2213.1 vs 1818) on push, and +26.3% (2088 vs 1653) on
  `pull_request`. Multiplying any of them into a whole-lane total assumes the
  core leg contends equally, and row 4 refutes that: killed at 2700s with the
  CLI leg at 2088s, its core leg had ≤ 612s and still had not finished, against
  416s healthy — **≥ +47% and unbounded**. Composing the widest CLI range onto
  the cheaper event gives 34.5 × 1.130–1.263 = 39.0–43.6 min, both _below_ the
  45 that row 4 already breached. So none of these killed runs yields a measured
  whole-lane contended figure; the pull_request tail is priced from row 4's
  observed **> 45 min** breach, not from a composed product. The previous
  55-minute cap added ten minutes. The killed runs provided no measurement of a
  completed lane, and the later contended runs above provide that measurement.
- **The margin's derivation.** `job cap − step cap` is 15
  minutes, which assumes the pre-step steps consume well under that. Measured
  on a warm host: job `148373469245` started 14:26:34Z and reached this step at
  14:28:36Z, two minutes. It is **not** a guarantee against a cold install —
  `Install dependencies` in this same job carries `timeout-minutes: 30`
  (`ci.yml:1191`), so an install within its own cap can push the step start
  past minute 15 and let the **job** cap fire first, which cancels the run and
  skips the failure-gated collectors. That residual is real and is not closed
  by the margin pin.

`scripts/tests/ci-platform-lanes.test.js` pins both literals and the margin
(`job cap − step cap ≥ 15`). The **job** cap must stay a numeric literal:
`.github/scripts/check-ci-budget.mjs` reads job-level `timeout-minutes` only
and counts an expression-valued one as an unbounded job, which would drop it
out of the declared budget total. That constraint does not apply to the step
key, which the checker never reads.

### Host load admission

`QWEN_CI_HOST_LOAD_MAX_RATIO` is the load-per-CPU ceiling of the
`Host load gate (self-hosted)` step in the unit-test shards. The gate samples
the five-minute load average from `/proc/loadavg` against `nproc`, waits up to
six samples ten seconds apart, and admits the job as soon as one sample clears
the ceiling. A host still at or above it fails the step before the suites start.

The gate cannot move a job: GitHub has already placed it, and only a re-run
lands it on another host. What it changes is when the job fails. The disk floor
gate beside it admits on free bytes and inodes, which say nothing about CPU
contention; on 2026-11-11 the hk1 pool ran 64-CPU hosts at load 53-98 with 28-140
concurrent Vitest processes, and that occupancy is what expires the 60-second
test budgets, Vitest's worker-to-main RPC budget, and the test step's whole
time budget. Refusing costs the install already spent and returns that
budget, with a message that says to re-run instead of a test failure no branch
authored.

**The gate is a backstop, not a predictor.** The default `2.0` is calibrated
against the five-minute load per CPU of the shards that failed on 2026-11-11 and
of four shards that passed on the same pool in the same hour:

| Shard | Host   | At entry | Median | Peak | Outcome                |
| ----- | ------ | -------- | ------ | ---- | ---------------------- |
| 2/2   | hk1-4  | 1.34     | 1.43   | 1.54 | worker RPC timeout     |
| 2/2   | hk1-30 | 1.45     | 1.42   | 1.54 | worker RPC timeout     |
| 2/2   | hk1-29 | 0.85     | 1.42   | 1.54 | 45-minute step timeout |
| 1/2   | hk1-7  | 0.94     | 1.40   | 1.49 | passed                 |
| 2/2   | hk5-27 | 1.03     | 1.03   | 1.19 | passed                 |
| 1/2   | hk2-32 | 0.75     | 0.97   | 1.18 | passed                 |
| 1/2   | hk3-28 | 0.48     | 0.67   | 0.87 | passed                 |

The bands overlap. A host that passed reached 1.49, while a host that failed
started at 0.85 — occupancy grew during the run, and only two of the three
failing hosts were already contended when their suites began. No entry-time
threshold separates them, so a ceiling tight enough to catch the contended two
would also refuse hosts that demonstrably pass. `2.0` sits above every reading
measured on a host that completed its suites: it refuses a host none of these
samples survived, and would not have fired on any incident in the table.
Tightening it should be expected to produce false refusals; raising it much
further makes the gate inert.

The RPC flake in that table is a different problem and this gate is not its fix:
deciding it needs the suite's own report, which does not exist before the suites
run. #16945 adds a lane-level re-run for exactly that shape — an all-green report
whose only unhandled error was the worker RPC timeout. The two are independent
and can be tuned or disabled separately.

The ceiling is a ratio, not an absolute load, because the pool mixes host sizes.
Set `off` to admit every host while the fleet is being resized. The gate runs
only on self-hosted Linux; GitHub-hosted and macOS lanes are unaffected, and an
unreadable CPU count or load average, or a missing `awk`, admits the job with a
warning rather than blocking a lane. A malformed threshold fails as the
configuration error it is instead of silently disabling the gate.

### Workspace test timeout

`QWEN_RELEASE_WORKSPACE_TIMEOUT_MINUTES` sets the job-level
`timeout-minutes` of each of the three `workspace_tests` shards in the release
pipeline. The timeout is sized by how busy the reserved host is rather than by
the suite itself, so raise it when the host is contended instead of assuming a
test regression.

### Vitest worker cap on self-hosted runners

`QWEN_CI_VITEST_MAX_WORKERS` caps the Vitest processes in the steps listed below
(`VITEST_MAX_THREADS` / `VITEST_MAX_FORKS`, with the matching minimum forced to
`1`) on the reserved self-hosted runners whose name starts with `ecs-qwen-`.
The `ecs-qwen-` prefix intentionally matches both the shared Linux ECS pool
(`ecs-qwen-*`) and the self-hosted Windows ECS runners (`ecs-qwen-runner-win-hk-*`,
labeled `ecs-win`): while `QWEN_CI_VITEST_MAX_WORKERS` is exported only by the
Linux main CI workspace-test step and the release `workspace_tests` and
`quality_scripts` steps, the per-workspace Vitest configs and per-test ECS
timeout branches read `RUNNER_NAME` directly so the Windows ECS lane inherits
those 60 s ceilings and ECS branches as well. Other
integration tests running Vitest that land on the same reserved pool in the CI
and release workflows do not consume `QWEN_CI_VITEST_MAX_WORKERS`. The release `integration_none` and
`integration_docker` jobs have their own fork cap,
`QWEN_RELEASE_INTEGRATION_MAX_FORKS` (default `2`), exported as
`VITEST_MAX_FORKS`.
The web-shell E2E smoke runs on the ARM64 pool with its own two Playwright
workers, so the cap does not apply to it. On GitHub-hosted runners
the variable is ignored and Vitest uses its own defaults.

Each Vitest run applies the cap on its own. The main CI workspace-test step
runs two lanes at once (`.github/scripts/ci/run-unit-test-lanes.sh`): the main
lane runs the CLI, serve, and core suites at the cap, and the side lane runs the other
workspaces' suites and `npm run test:scripts:unit` at half the cap, at least 1,
so at its peak the step runs the cap plus that half. On GitHub-hosted runners
the side lane's Vitest runs use 2 workers.

The step runs in three shards (`Linux unit tests (shard N/3)`), each passing
`--shard=N/3` to every one of those Vitest runs. The shards apply the cap on
their own too, so the pool sees up to three such steps at once. They install
without the `prepare` build and unpack the tree `test_build` built once.
`Test (ubuntu-latest, Node 22.x)` passes only when the build and every shard
pass.

The [Linux unit sharding design](../../design/2026-12-12-linux-unit-sharding.md)
describes how CLI, core and web-shell pair expensive files using checked-in
JUnit weights. Each shard's job summary lists first-attempt Vitest durations by
workspace.
The two lanes overlap, so adding those durations overstates elapsed time.

`test_build` is the only job that builds. It builds through
`scripts/ci-build-cache.mjs`: a pull request restores the build its base
commit's `main` push saved (`key --at <base>`), falling back to the newest
cached build, and rebuilds only the workspaces whose inputs changed: a
workspace's tracked files other than tests, the allowlisted root files,
`tsconfig*.json`, `patches/`, the allowlisted build scripts, and the workspaces
it depends on. A push to `main` always builds from scratch and saves that
build. The cache key
carries no CPU architecture: the x64-labelled pool includes ARM64 hosts, and
the only architecture-specific output, the bundle's opentui native library,
is recopied for the host after every restore and unpack
(`ci-build-cache.mjs host-assets`).

The unit-test shards, the two `Integration Tests (no-AK, shard N/2)` shards
and the two web-shell smoke shards all unpack that one tree. `test_build`
also runs the checks that read it, the serve fast-path bundle closure, the
core subpath exports and the settings-schema freshness check, which
`Lint & Static` used to build for.
`Integration Tests (no-AK, No Sandbox)` passes only when the build and every
integration shard pass. A draft pull request skips the integration shards and
the browser smoke; marking it ready for review starts the run that includes
them. A change confined to `packages/managed-agent-server/` or
`packages/sdk-java/` (except the files TypeScript suites read) classifies as
`java_only`: `Lint & Static` runs its payload plus the `scripts/tests` suites
that name those trees, and the TypeScript build and test lanes skip.

### Related variables outside test execution

`release.yml` also exposes `QWEN_RELEASE_STATIC_TIMEOUT_MINUTES` (default `60`,
controlling the `quality_static` lint lane) and
`QWEN_RELEASE_BUILD_TIMEOUT_MINUTES` (default `45`, controlling the
`quality_build` packaging lane). Because they govern static linting and artifact
builds rather than test execution, they are outside this page's test execution scope.
