# Linux test isolation and worker RPC retries

[English](2026-12-13-unit-test-stability.md) | [简体中文](2026-12-13-unit-test-stability.zh-CN.md)

## Evidence

The [three-run sample](2026-12-12-linux-unit-sharding.md) puts median JUnit time at 245 seconds for the QuickJS runtime suite and 144 seconds for middleware dispatch. One worker used to own each file. In [#13384](https://github.com/QwenLM/qwen-code/issues/13384), [a CLI run](https://github.com/QwenLM/qwen-code/actions/runs/44983442381/job/137090774022) reported 23,448 passing tests and a worker timeout calling `onTaskUpdate`. Repeating the same workload still failed. These observations identify scheduling and retry risks. They do not establish a wall-time saving or a single root cause.

## Decisions

The [autofix verification sample](2026-12-02-session-test-partitioning.md) took 391.94 seconds locally for 73 cases. Split the 43 baseline and growth checks from the 30 coverage protection checks. Both files share the same isolated Git fixture and retain their own source-based checks. Keep the existing timeouts and worker counts.

Separate model requests and host services (store, environment, settings and telemetry) from the remaining runtime tests. Split middleware failure recovery and timeout cases from registration and API checks. Each file owns its runtime and log arrays and retains the original disposal hook. Keep real workers, test bodies, per-file isolation and the existing per-test retry policy. Disabling isolation could share mocks, timers and process state across files.

On ECS the Linux main lane normally caps Vitest at four workers and the side lane at two. Keep those first attempts. For each workspace or scripts suite with an all-passing report and only worker RPC timeouts, retry alone at half its lane's cap, rounded down to at least one. This reduces competing worker updates but may lengthen the retry. Each extra attempt needs the same evidence from its immediate predecessor. A recovered suite stops, and a different error stays fatal even when another suite can retry. The 55-minute step limit still applies.

## Verification and rollback

Compare the moved groups and hooks with the original and check that all five files are collected. Use a stub npm to exercise both lanes, repeated timeouts and a later ordinary failure. Compare slower-shard duration, RPC incidents and retry minutes on comparable full PR runs. Refresh the [weights](2026-12-12-linux-unit-sharding.md#refreshing-the-weights) only with three complete successful ECS PR samples covering the new files. Until then the original paths retain their historical weights and new paths start unweighted. Set `QWEN_CI_RPC_RETRY=off` to stop suite retries immediately. Recombine the suites if extra file startup outweighs parallelism.

## Weekly report and merge queue

In [PR #20019, run 48975708186](https://github.com/QwenLM/qwen-code/actions/runs/48975708186), the last of the four required automatic checks completed 58m19s after creation. The no-AK check alone finished at 28m47s. This full run missed the 15-minute goal. Keep the merge queue disabled and use weekly samples to reassess.

On Monday at 03:23 UTC or on manual dispatch from `main`, a GitHub-hosted job reads seven complete UTC days of CI metadata. It writes only an Actions summary. It checks out the reporting script from the trusted workflow commit with credentials disabled. There is no PR checkout, artifact download, log parsing, comment, retry request or repository setting change.

- Sample up to four PRs and two main pushes per day, spaced across the latest 100 completed runs of each event after excluding cancellations and non-test conclusions. Compute nearest-rank P50 and P90 over actual job attempts. Ignore skipped jobs and discard truncated job lists. At most 211 API reads cover the rules, daily run lists, jobs and up to 50 annotations per selected PR build, lint and Linux shard job.
- For successful PR builds a skipped pack after a successful restore and build indicates reuse of the shared tree or scoped cache, including fallback keys. A successful pack indicates a miss for that cache alone. Report Core, CLI and Web Shell `dist` restores separately when `Restore large workspace outputs` succeeds. Require one `CI workspace cache` notice matching `core=1 cli=0 web-shell=1`, with each digit either 0 or 1. Missing, malformed or duplicate notices contribute no observations. Push builds always start clean. Measure verified actionlint and ShellCheck archive hits among observed installer lookups. Preinstalled tools perform no lookup. The current ESLint command has no result cache.
- A successful repeat of a failed job within one run is a **suspected** flake. Count its runner-minutes separately from observed worker RPC retries, which may overlap. Neither measures individual Vitest retries. Missing notices leave gaps.
- On successful Linux shards, read local JUnit reports for at most ten seconds, 32 MiB per report and 128 MiB total. Emit the 20 highest file durations. The report ranks maximum observed seconds per file across shard lists. Treat notices as untrusted data. Only bounded numbers and restricted test paths reach the summary. Missing observations cannot prove a speedup.
- Measure eligible full PR runs targeting `main` from run creation through the last required automated check, including queueing and reruns. Check the active rules against classification, lint, Linux unit and no-AK integration plus the separate human Approval gate. Require both no-AK shards to execute the integration gate successfully. Reduced profiles can report green jobs while skipping those steps. Exclude drafts without integration and fast profiles. A sample reaching 15 minutes misses the target. A positive signal requires all eligible measured runs below 15 minutes, at least ten over three or more days, matching rules and no incomplete or failed eligible samples. Compare consecutive weeks and review approval and platform requirements separately before considering a queue.

Check the weekly fixture against a 15-minute boundary, cache fallback, a recovered job and invalid path markup. Inspect the first scheduled summary for notice coverage and compare build outcomes with actual cache restore logs. Disable the report workflow to stop collection from the API. Remove the advisory notices independently if they add cost.
