# S5.5a · Local Hosted Harness session-route baseline

[中文](managed-s55.zh-CN.md)

This small sample measures the whole Node process, not the complete Hosted Harness server or production costs. The real Hosted Harness session routes ran on a minimal Express app; the synthetic Store adapter, simulated model and HTTP driver shared one PID. The probe set `maxSessions`, `coldOpenLimit` and `maxTurns` to 4.

Each tenant configuration ran once, with five turns across four sessions. The HTTP driver sent one prompt to session 0, then sent four prompts in parallel, one per session. The probe did not test whether the routes would reject a fifth concurrent prompt.

On 2026-12-29 four synthetic text calls overlapped in each run. All four sessions were closed and released, but 30 s later PSS was still 11.85 / 11.00 MiB above idle (one / two tenants). This short observation establishes neither a leak nor the cost of adding a tenant.

## Memory

Linux process memory in MiB: `VmRSS` from `status` and `Pss` from `smaps_rollup`. Each cell is the median of five reads about 110 ms apart, with min–max when distinct after rounding. Active windows keep all four sessions resident. Release windows start at +5 and +30 s, without forced GC.

| Window          | 1 tenant RSS           | 1 tenant PSS           | 2 tenants RSS          | 2 tenants PSS          |
| --------------- | ---------------------- | ---------------------- | ---------------------- | ---------------------- |
| Listening, idle | 263.49                 | 192.82 [192.82–192.83] | 264.86                 | 193.72 [193.72–193.73] |
| 1 resident      | 266.11                 | 194.53 [194.53–194.54] | 266.95                 | 195.61 [195.60–195.63] |
| 4 resident      | 267.71                 | 196.36                 | 267.19                 | 195.94                 |
| 1 active        | 268.48                 | 197.35 [197.26–197.39] | 267.96 [267.70–267.96] | 196.94 [196.85–196.98] |
| 4 active        | 275.34 [269.25–276.21] | 204.05 [198.24–205.11] | 275.41 [269.24–275.41] | 203.97 [198.03–203.99] |
| Released +5 s   | 275.85                 | 204.66 [204.65–204.66] | 275.67                 | 204.73 [204.72–204.73] |
| Released +30 s  | 275.85                 | 204.67                 | 275.67                 | 204.72                 |

From unrounded medians, first resident minus idle (RSS/PSS): +2.61/1.71 and +2.10/1.89 MiB. Subsequent `(4 − 1) / 3`: +0.54/0.61 and +0.08/0.11 MiB per session. Memory changed within the four-active windows; these are snapshots, not steady-state slopes.

## Turns and scope

| Tenants | First ms | Next batch median [range] ms | Four-way overlap ms | Batch CPU ms (1 / 4) | Complete / error |
| ------- | -------- | ---------------------------- | ------------------- | -------------------- | ---------------- |
| 1       | 1257     | 1309.5 [1296–1312]           | 1193                | 255.869 / 765.043    | 5 / 0            |
| 2       | 1251     | 1272.5 [1272–1274]           | 1196                | 242.434 / 755.538    | 5 / 0            |

Loopback HTTP prompt to first inactive status (25 ms polling), checked against transcript completion. Session 0 ran twice (second: 1296 / 1272 ms); the other three ran once. Model entry/exit intervals intersected across four distinct sessions for all five samples in the four-active window. Same workspace, no tools, `ping` → model text `OK` (2 UTF-8 bytes; 1200 ms synthetic delay). CPU is process user + system through transcript checks, including sampling.

- Build source `df604f8edcbbf71ad1bfbf0f954ff793282433ea`: the run used a pre-existing local dist without rebuilding. The checkout target was `d62532582e26e57fb42f4a8bc5c8492c68da5e36`; the directly exercised session-route modules were unchanged, and newer extension-prewarm and local-orchestration code was not part of the mounted probe. The later `d33e5f7b05639325fe4ffc7c92e58edb8949f63d` checkout had identical tracked packages and lockfile to the target, but occurred after the build and did not supply the measured dist. Node v26.12.1, 64 available CPUs; visible cgroup v1 root CPU quota −1, memory limit 9223372036854771712 bytes. No dedicated resource reservation.
- The session routes used a local JSONL journal. RSS is not exclusive memory, and the contributions of the individual components cannot be separated. The full CLI, work polling, Hosted Harness profile and instance orchestration, control plane/JDK, Broker and Worker did not run.
- Each run used a fresh process in a separate Bubblewrap namespace with an empty temporary HOME, synthetic identifiers and loopback networking only. The Store factory recorded the same PID for all four sessions within each run (one tenant or two alternating tenants). An empty resident-session table and four free claim slots confirmed release. Both processes exited.
- These observations cover neither real providers nor physical tenant isolation. Do not extrapolate to large-scale concurrency or unit prices.
