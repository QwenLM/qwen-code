# Balancing the two Linux unit test shards

[English](2026-12-12-linux-unit-sharding.md) | [简体中文](2026-12-12-linux-unit-sharding.zh-CN.md)

## Problem and scope

In [run 48975708186](https://github.com/QwenLM/qwen-code/actions/runs/48975708186),
each shard collected 849 CLI files. Their CLI durations were 22m20s and 28m31s.
The artifact steps took 120s and 131s to upload 33 reports each, most of that
before the file count appeared. Host load also differed. A historical replay
cannot measure how much wall time CI will save.

Keep both jobs, worker limits, retries, suites, coverage policy and required
checks. Defer changes to the runner pool and shard count.

## Assignment and reporting

CLI, core and web-shell select the sequencer when `UNIT_TEST_SHARD` is set. With
two shards, sort discovered files by descending historical seconds, breaking
ties by package-relative path with the package name included. In each successive
pair, give the costlier file to the lighter shard and the other file to its
peer. An odd last file goes to the lighter shard. Pairing keeps file counts
within one because JUnit omits collection costs. Unmeasured files have zero
weight and remain in the plan. Vitest still orders execution within each shard.
Both runners must discover the same relative paths. No live downloads, local
cache state or absolute checkout paths determine membership.

The job summary uses each workspace's first Vitest duration from the existing
batch log. A missing duration yields no row. Retries remain visible in the log.
The main and side lanes overlap. Both the raw XML upload and the badge use
the same bounded workspace paths. When adding a workspace at a new depth,
update both lists and the workflow tests together.

## Refreshing the weights

Use complete pairs from at least three distinct successful full Linux PR runs
on ECS. Check both jobs' runners before downloading. The offline script reads
each run's metadata alongside the ZIPs and rejects mismatched IDs, non-PR
events, unsuccessful runs and any archive missing a tracked package report.
The initial sample used 48967206410, 48972596238 and 48973548381. Download
while the seven-day artifacts exist.

```bash
dir=$(mktemp -d)
runs=(48967206410 48972596238 48973548381)
for run in "${runs[@]}"; do
  gh api "repos/QwenLM/qwen-code/actions/runs/$run" \
    --jq '{id, event, conclusion}' > "$dir/$run.json"
  for shard in 1 2; do
    id=$(gh api "repos/QwenLM/qwen-code/actions/runs/$run/artifacts" \
      --jq ".artifacts[] | select(.name == \"test-results-22.x-ubuntu-latest-shard-$shard\") | .id")
    gh api "repos/QwenLM/qwen-code/actions/artifacts/$id/zip" > "$dir/$run-$shard.zip"
  done
done
python3 scripts/ci/refresh-unit-weights.py "$dir" "${runs[@]}"
```

Review the output before replacing `scripts/ci/linux-unit-weights.json`. It
keeps rounded median seconds for files observed at least three times with a
median of at least 10s. Refresh when the slow files change or the shard gap
persists. Renamed files start unweighted and stale entries cannot select files.

## Acceptance and rollback

- Compare disjointness and exact file coverage across two independent roots
  and discovery orders. Replay separate PR artifacts and compare the sum of
  JUnit seconds per shard. This estimates balance only.
- Confirm the artifact still includes every original report path and no
  dependency copies. Check the duration table and the original exit status
  with a failing batch.
- Compare the slower job's median and p95, upload duration, queue time and
  failure rate on comparable full runs. Separate pushes from PRs and check
  host load throughout each run. To restore the default split, remove the
  sequence setting and its import from all three Vitest configs together.
