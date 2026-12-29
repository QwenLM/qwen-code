# Complete macOS CI within bounded jobs

[中文版](./macos-ci-test-groups.zh-CN.md)

## Problem

The macOS Node job in run 40885875352 exceeded its 60-minute limit twice. In the second attempt, installation took about 13 minutes and tests continued making progress until cancellation. The CLI suite had not finished, so later workspace and script suites never ran. One hook also timed out; partitioning does not establish that this separate failure is fixed.

## Decision

Keep the 60-minute limit and all existing assertions. Run CLI in three Vitest shards, core in two, the other workspace suites in one group, and standalone/runtime plus root script tests in one group. Disable matrix fail-fast so a failing group does not cancel the others. Run the existing portable process smoke once in the scripts group.

The remaining workspace group obtains all declared `test:ci` scripts from npm's workspace metadata and excludes only CLI and core. Newly added workspace suites therefore enter the run automatically. Heavy groups select workspaces by path to avoid confusing the CLI with the identically named root package. No group uses test filters, `--if-present`, or `--passWithNoTests`.

## Failure handling

Keep the original `Test (macos-latest, Node 22.x)` name as an aggregate check. It succeeds only when the entire matrix succeeds; failed, skipped, or cancelled groups cannot yield a green aggregate. The scripts group executes both standalone and helper suites and retains either failure. Workspace discovery failure or an empty remaining group fails closed.

Record the additional five-minute aggregate job in the workflow budget (nine declared jobs, 305 declared timeout minutes). This budget counts job definitions, not matrix expansion; each macOS execution group still has its original 60-minute limit.

## Validation and limits

CI contract checks pin the complete shard partition, automatic inclusion of new workspace suites, failure propagation, and the aggregate result. No local tests or builds were run. The complete workflow must demonstrate that all groups finish within their existing limits; the previous hook timeout still requires investigation if it recurs. Seven installations cost more runner time, trading repeated setup for completion and independent failure reports. Existing trigger, permission, and checkout rules remain in place.

The first complete partitioned run exposed workflow fixtures that previously had not been reached on macOS. Keep their assertions and make the exercised shell paths work with the system Bash 3.2: read failed-job IDs without `mapfile`, safely iterate empty issue-family arrays under `nounset`, and reject missing OSS credentials with an explicit exit. Include shell stderr in issue-routing assertion diagnostics. These changes require remote validation; the remaining CLI and Windows failures are not established as resolved by them.

## Update 2026-12-29: the same groups on macOS and Windows

### Problem

The Windows lane still ran everything in one job and no longer finished: the nightly was cancelled at its 120-minute limit every night from 2026-12-25 to 12-28. In run 52367219499, core took 37 minutes and serve was half done after 61. Web Shell, the channel packages, the script tests, the installer tests and the Hosted process suite never started. The CLI stopped at its first failure, because its `test:ci` passes `--bail=1`, so 61 of its 1,215 files ran.

macOS was close to the same state. On the same nights the group of remaining workspaces was cancelled at 60 minutes, because Web Shell alone needs more than 30 there. In that run the slowest CLI group, which also ran serve, took 58 minutes, and a CLI shard with a failure stopped after 125 of 405 files.

### Decision

Both lanes run the same groups through one script: CLI in two shards, serve in three, core in two, Web Shell in two, the remaining workspaces, and the scripts. This replaces the macOS group list above. Every group keeps the 60-minute limit. At the speed of that run, the slowest so far, the longest group should need under 50 minutes on macOS and under 40 on Windows, including setup.

The CLI group runs the package's `test` script, which is `test:ci` without the bail. Linux CI and releases still use `test:ci`, so [their failure policy](./hosted-harness-settle-budget.md) does not change.

`Test (windows-latest, Node 22.x)` becomes an aggregate check with the same rules as the macOS one.

### Windows failures

The Windows suites still have known failures, so failing tests only leave a warning, as before. A suite that does not run to its end is not one of them. In the first nightly with these groups the script tests ran out of memory after 95 of 265 files, and the job was still green. So after a failure the group script reads the JUnit report of every suite in the group. Vitest writes the totals only once a run is over, so a report without them means that the suite crashed or never started. Then the script names the suite and the group fails.

A Windows group also fails when its setup fails or it reaches the limit. The scripts group fails when the installer tests or the Hosted process suite fail, too. Its first pass leaves the installer tests out on Windows, because the pass that gates them runs them anyway. Once a suite passes on Windows, its warning can become a failure.

Serve gets the same 60-second test and hook ceilings on the Windows runners as on macOS. On the slowest run, three of its tests timed out that pass on other nights.

### Cost

Windows now installs and builds eleven times instead of once, macOS eleven times instead of seven. The workflow budget grows from 25 to 40 expanded jobs. Both lanes run only nightly, in a merge queue, or when dispatched.
