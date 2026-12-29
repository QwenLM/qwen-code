# S5.5b · Five release cycles in one Hosted Harness process

[中文](managed-s55b.zh-CN.md)

**Resident sessions returned to zero in all five cycles. Process memory did not return to startup idle.** Two synthetic tenants created and released 20 sessions. Transcripts confirmed 25 completed turns and zero errors. Five seconds after release, PSS rose to 213.62 MiB in cycle 3 and fell to 204.71 MiB in cycle 4. It did not grow monotonically. At 60 seconds after the last release, RSS, PSS and heapUsed exceeded idle by 11.75, 11.88 and 11.99 MiB respectively. One short run neither establishes nor rules out a leak.

## Window medians (MiB)

| Window    | PSS with four active | Idle or post-release RSS |    PSS | heapUsed |
| --------- | -------------------: | -----------------------: | -----: | -------: |
| Listening |                    — |                   264.12 | 193.06 |   111.16 |
| 1 +5 s    |               203.61 |                   276.18 | 205.03 |   116.63 |
| 2 +5 s    |               205.39 |                   277.10 | 205.82 |   111.85 |
| 3 +5 s    |               213.43 |                   284.58 | 213.62 |   116.87 |
| 4 +5 s    |               204.66 |                   275.86 | 204.71 |   109.44 |
| 5 +5 s    |               204.76 |                   275.86 | 204.88 |   123.08 |
| 5 +30 s   |                    — |                   275.86 | 204.88 |   123.12 |
| 5 +60 s   |                    — |                   275.86 | 204.94 |   123.15 |

The four-active column uses a separate window before release in the same cycle. Other columns are relative to listener readiness or that cycle's last DELETE response. Release window labels are nominal; each window contains five readings about 0.11 seconds apart: VmRSS from Linux `/proc/self/status`, Pss from `smaps_rollup` and Node `process.memoryUsage().heapUsed`. Deltas use unrounded medians. No forced GC; heapUsed is not a live-object measurement.

## Method and evidence

- This run and [S5.5a](managed-s55.md) used the same `d33e5f7b05639325fe4ffc7c92e58edb8949f63d` worktree, whose tracked `pnpm-lock.yaml` and `packages/` contents matched the `d62532582e26e57fb42f4a8bc5c8492c68da5e36` reference target. The probe read the same pre-existing local `dist` as S5.5a without rebuilding it; S5.5a records `df604f8edcbbf71ad1bfbf0f954ff793282433ea` as its build source, which predates the `d33e5f7` checkout. It ran on 2026-12-29 on a Linux host with Node v26.12.1 and 64 available CPUs.
- One HTTP listener served all five cycles. The Store factory recorded the same process ID for all 20 sessions.
- Real Hosted Harness session routes and local JSONL journals. In each cycle, four new sessions were created in one workspace, alternately assigned to the two synthetic tenants (A/B/A/B), as verified at the Store factory. Session 0 ran alone, then all four ran together. Synthetic model: 1200 ms wait, `ping` → `OK`, no tools. All five four-active samples in each cycle fell within the intersection of the four model calls.
- Immediately after deletion in each cycle, `isDrained()` was true and `freeClaimSlots()` was 4. All 35 post-release readings also met both conditions with zero active calls. Without an instance ID the drain check directly tests whether the session map is empty.
- Before post-release sampling in each cycle, the probe removed temporary transcripts, cleared its session array and prompt mappings, streamed cycle records out of process and reset its collections. The HTTP driver, synthetic Store, model and sampler still shared the process. Allocations and uncollected objects cannot be attributed to individual components. No full control plane, real provider or capacity test.
- Exclusive locks serialized preparation and sampling with related benchmarks. Bubblewrap isolated a temporary home directory, synthetic identities and loopback-only networking. The run exited successfully with no residual test processes observed.
