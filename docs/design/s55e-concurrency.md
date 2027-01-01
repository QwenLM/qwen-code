# S5.5e: Local Hosted Harness concurrency

[English](s55e-concurrency.md) | [简体中文](s55e-concurrency.zh-CN.md)

2026-12-30 (UTC+8), Linux, Node v26.12.1, `607147cd423e32f588bad388e8bdaeb0f8d552b7`.

**With eight resident sessions on one Harness, all eight model waits overlapped for at least 1179.67 ms in each of the three timed batches.** The synthetic model used a fixed 1200 ms wait. Each of the 84 timed turns across all widths showed one new `turn_complete` and no error events. From one to eight sessions, throughput rose from 0.768 to 5.121 turns/s (6.66× using unrounded rates) and per-turn end-to-end P95 increased by 382.25 ms. The probe measured overlapping waits and did not test parallel inference or establish a production concurrency limit.

## Results

Times in ms, nearest-rank P50/P95. For each batch, subtract the latest wait start from the earliest wait end on the model child's monotonic clock. A positive minimum across batches means all requests at that width waited simultaneously for part of every batch. Wait measures the actual duration of the 1200 ms sleep before streaming, not HTTP round-trip time.

| Observed width | Turns / batches | Min overlap | Wait            | Batch           | End to end      | Turns/s | Errors |
| -------------- | --------------- | ----------- | --------------- | --------------- | --------------- | ------- | ------ |
| 1              | 20 / 20         | 1200.19     | 1200.66/1201.49 | 1295.69/1326.07 | 1295.66/1326.04 | 0.768   | 0/20   |
| 2              | 20 / 10         | 1192.14     | 1200.64/1201.05 | 1400.25/1637.87 | 1399.00/1634.91 | 1.396   | 0/20   |
| 4              | 20 / 5          | 1168.34     | 1200.69/1201.35 | 1506.22/1650.89 | 1504.36/1648.91 | 2.638   | 0/20   |
| 8              | 24 / 3          | 1179.67     | 1200.48/1201.14 | 1540.06/1710.79 | 1537.25/1708.29 | 5.121   | 0/24   |

**CPU and PSS include the in-process fixtures but exclude the separate synthetic model process.**

| Width | CPU % of one core | CPU ms/turn | In-flight PSS MiB P50/P95 | Samples | Timed model POST body B (min–max) |
| ----- | ----------------- | ----------- | ------------------------- | ------- | --------------------------------- |
| 1     | 26.37             | 343.16      | 225.49/228.95             | 240     | 10589–12375                       |
| 2     | 30.89             | 221.22      | 211.59/222.79             | 116     | 10589–11435                       |
| 4     | 42.31             | 160.42      | 211.63/225.03             | 59      | 10589–10965                       |
| 8     | 60.91             | 118.95      | 239.45/249.18             | 35      | 10589–10777                       |

## Scope and limits

Each width used one fresh Harness and one synthetic tenant/workspace. Sessions opened sequentially. After one excluded warm-up batch per width (15 turns total), each synchronized batch sent one `ping` per resident session, with one chat POST and SSE `OK` per turn and no tool calls.

End-to-end timing ran from `/prompt` through `/status` polling every ~30 ms until `/transcript` showed one new `turn_complete` and no error events. The [transcript route](https://github.com/QwenLM/qwen-code/blob/607147cd423e32f588bad388e8bdaeb0f8d552b7/packages/serve/src/hosted-harness-session/observation-routes.ts#L243-L259) emits `turn_complete` for both completed and cancelled turns. The published aggregates cannot distinguish the two. To verify normal completion for this probe, match each prompt to its event by `promptId` and check that `data.stopReason` is `end_turn`.

Throughput and CPU per turn use all timed turns at each width. Throughput divides that count by the sum of batch durations, each measured from dispatch to the last transcript check. This excludes boot, session opening, warm-up and cleanup. History grows at different rates. At widths 2/4/8 the batch-latency P95 equals the maximum batch latency. Short runs cannot establish steady-state tails or memory per session.

CPU % is the sum of `process.cpuUsage()` user and system time over those batches divided by wall time, expressed as a percentage of one core. PSS pools Linux `smaps_rollup` readings every ~100 ms while IPC showed all model waits were active. It does not measure peak memory. The measured process ran real Hosted Harness routes and runtime alongside the HTTP driver, polling, sampling and local JSONL/resource store fixtures. Managed store, lease and publication responses were simulated. No live control plane or real provider was involved.

The direct-HTTP probe used default route options. Initially, `freeClaimSlots()` returned 8 for cold opens and `freeTurnSlots()` returned `undefined` because `maxTurns` was unset. Direct HTTP does not measure pull scheduling. The test did not change limits, retry rejected requests or exceed eight sessions. See [slot accounting](https://github.com/QwenLM/qwen-code/blob/607147cd423e32f588bad388e8bdaeb0f8d552b7/packages/serve/src/hosted-harness-session.ts#L577-L600) and [cold admission](https://github.com/QwenLM/qwen-code/blob/607147cd423e32f588bad388e8bdaeb0f8d552b7/packages/serve/src/hosted-harness-session/session-open.ts#L2049). The earlier [S5.5a baseline](../benchmarks/managed-s55.md) ran the model in-process and set `maxSessions`, `coldOpenLimit` and `maxTurns` to 4.

## Local verification

One exclusive lock covered the offline rebuild and all runs. Bubblewrap isolated PID and network namespaces with loopback only, a temporary home directory and synthetic identity. All four instances drained, children exited normally and temporary builds were removed. Counts, timings, overlap and exits were checked against the original local samples. The report contains aggregate results only; scripts and samples remain local.
