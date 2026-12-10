# Bounded Session Retention and Cold-Restore Latency

[中文版本](./session-switch-restore-latency.zh-CN.md)

Issue: #19755. Scope: both the detach–reload gap and cold-restore profiling/trimming requested by the user.

## Problem and current state

`qwen serve` closes an idle session synchronously when its last registered client detaches. A subsequent `load` must find the persisted record, reconstruct a selective transcript projection, recreate the ACP session, and rebuild replay state. The globally installed CLI reproduces this as `last_client_detached` followed by a cold `load`; an immediate `status` returns 404 and a later `load` returns `attached:false`.

Cold restore already has selective replay pagination, bounded replay projections, persisted-session startup profiling, and live-session attachment spanning. The existing timing fields separate transcript indexing, selected-record reads, replay, registration, and other stages. They do not establish a single dominant hotspot for every transcript shape. One conditional defect is structurally visible: reconciliation of a dangling prompt ledger calls the legacy full-session loader after the ACP child already restored the same transcript.

## Proposed changes

### 1. Reuse the existing close grace machinery

`sessionPromptSettledCloseGraceMs` remains the single automatic-close grace option. `qwen serve` will default it to 60 seconds; an explicit zero preserves immediate close. The lower-level Bridge default remains zero so direct embedders do not silently change behavior.

When the final registered client detaches, an otherwise-auto-close-eligible entry receives a detached-retention stamp and uses the existing unsettled-close timer and idle reaper. Warm `load` registration clears detached retention and its timer. A later detach starts a fresh bounded window.

Only sessions admitted by the existing automatic-close predicate are eligible. Closing/resetting/quarantined entries, active or queued prompts, background turns, Goal drains, background shells, held child work, event subscribers, and remaining registered clients continue to block retention or close. Worktree reset bypasses the grace so `severSessionClients` retains its existing immediate, conditional-close semantics.

### 2. Bound retained entries and reclaim under pressure

At most four detached-retained entries per workspace runtime may use the grace. When the retention cap is full, or `maxSessions` is already full, the current detach follows the original immediate conditional close. This reserves admission headroom without adding a second session-admission algorithm.

Explicit close, delete/archive teardown, kill ownership, channel failure, and runtime shutdown continue to use their existing unconditional paths and clear the grace. The daemon's existing metrics sampler will classify root memory pressure at its normal five-second tick. At hard or critical pressure, every active workspace runtime releases eligible detached-retained entries oldest-first through `closeIfChildUnheld`; attached and work-owning sessions remain protected. `memoryPressureMode: off` disables pressure issues and this new remediation while keeping pressure readouts available. Entry count, TTL, and pressure reclamation bound retention without adding a second timer.

### 3. Profile cold restore before selecting its optimization

Run isolated real-daemon benchmarks with alternating before/after samples and separate file/process caches where relevant. Measure HTTP wall time plus existing restore-stage attributes, memory, and session identity. Cover:

- paginated `historyPageSize:200` in frontier and foliate forms;
- full replay for SDK/ACP consumers that omit page size;
- compressed and uncompressed model history;
- small and large transcripts, including oversized records;
- clean and one-dangling prompt ledgers.

Keep fresh ACP-channel startup separate from restore-stage costs and report unattributed overhead explicitly. A reliable existing harness may be used instead of duplicating its setup.

Select the smallest optimization supported by these measurements. The initial candidates are repeated whole-replay serialization and the conditional legacy full load in dangling-ledger reconciliation; a cached or skipped fresh index is not an acceptable shortcut because writer-lease and snapshot validation require the current transcript authority. Any optimization must preserve canonical model history, replay shape/cursor semantics, pagination caps, degradation, artifact restoration, and subsequent prompt behavior. If measurements reject both candidates, profile the next measured hotspot instead of claiming an unmeasured speedup.

## Files expected to change

- ACP Bridge lifecycle/types and collocated tests for detached retention and pressure release.
- CLI serve defaults, metrics-sampler wiring, daemon configuration documentation, and tests.
- One measured cold-restore site and its collocated regression/performance-counter tests.
- The issue reproduction, E2E plan/results, and this design record.

## Acceptance criteria

1. With the default production configuration, detach leaves an idle persisted session live for the bounded window and a reload during that window returns `attached:true` with the same session identity.
2. Expiry, the four-entry bound, `maxSessions`, reset, explicit close/kill, and hard/critical memory pressure release only the intended eligible sessions; attached sessions and reported background work survive.
3. Text/no-subscription behavior preserves the reported hang fix: session notifications do not masquerade as ordinary text replies.
4. The cold benchmark publishes comparable before/after measurements. The chosen optimization removes measured work and produces identical externally observable restore results.
5. A large-session smoke test covers paginated and full replay, huge lines, adjacent-session switching, background tasks, and worktree operations, with no session/history loss or endless spinner.

## Scope boundaries and open questions

The work does not create an unbounded session cache, a second supervisor/reaper, or a cross-process transcript-index cache. It does not weaken close guards, writer-lease ownership, snapshot checks, replay caps, or reset containment. Background tasks and unconfirmed work are retained by their existing work-ownership rules rather than by the new detached grace.

## Delivered mechanism and corrective-round measurements (2026-12-10)

The baseline selected a duplicate legacy session load when exactly one dangling prompt's ledger must be reconciled. The delivery replaces that conditional duplicate with the result of the selective projection that the ACP child already computes. `classifySessionPromptReconciliation` is the single shared classifier for projected and legacy fallback paths. A projection request selects all active-chain uuids needed by the shared classifier, including Goal bootstrap pre-read records, while ordinary replay remains paginated/bounded. The child sends `qwen.session.promptReconciliation` as private transport; the bridge checks the full `{ v:1, promptId, at, tailUuid?, latestOtherTerminalAt, wedgedOtherTerminal }` request target, extracts its outcome, and removes it from every stored/public state. Ledger consumption requires exact current target agreement (including attribution provenance) before avoiding `SessionService.loadSession`. If the ledger or target cannot prove identity, admission, or outcome, it falls back to the authoritative loader. The deferred fire/discard branch and ordinary branch both receive that exact verdict. Legacy full-load attribution remains fail closed for ambiguous history.

Retention is served by one existing automatic-close mechanism, not a second cache daemon. Production `qwen serve` resolves 60 seconds by default and passes the resolved value to every runtime constructor; zero is still immediate close. First claiming the grace after prompt settlement cancels that earlier deadline and starts a fresh detach timestamp. A successful reattach cancels the detached-retention claim. A pressure-reclaim pass revalidates current retention ownership, zero clients, and auto-close eligibility immediately before each sequential conditional close. Only real detached-retention entries count toward the four-entry cap; `maxSessions` preserves a headroom slot for a replacement. Worktree reset, explicit close, kill, failed initialization, and runtime shutdown keep the conditional or unconditional existing close paths. `memoryPressureMode:'off'` retains pressure readouts but suppresses issue creation and targeted reclamation, not bounded replay or ordinary idle teardown.

Reproduction entry points are `.qwen/e2e-tests/issue-19755-lifecycle.mjs` and `.qwen/e2e-tests/issue-19755-cold-benchmark.mjs`. `frontier` is the ordinary active-chain fixture; `foliate` indexes two abandoned-branch records while requiring projection of exactly the same 961-record main chain. The harness supplies `ISSUE_19755_CORPUS=large-24mib` and `ISSUE_19755_REPEAT=3`, an isolated HOME/runtime per daemon, `QWEN_ENTRY=<fixed worktree>/dist/cli.js`, and an explicit before arm `/tmp/qwen-issue-19755-baseline-build/dist/cli.js` built from unchanged `b5698f6b07c`. It alternates primary/baseline ordering across three repetitions and makes zero real-model calls.

For the final corrective-round fixed bundle, SHA-256 was `7abe480c1b3d09b5dea9b7adbc84e6bc8632e36bd392c3a81c5c4a3638c5fc51`; a subsequently rerun current CLI/workspace after a test-only revision retained the same production sources. Independent verification by the test-engineer completed 6/6 groups (26/26 lifecycle checks) and six new 24 MiB samples. Default detach→one-second load returned `attached:true` in 31.14 ms with the same session id and transcript. Twelve follow-up daemons plus the original exited 0. Deferred HTTP worktree reserves, coordinator placement, and reconcile argument identity were verified by a live `/tmp` rig, not just the small capability propagation test.

The final A/B directory is `/tmp/qwen-issue-19755-cold-review-fix-r2-ab`. Thirty-six samples were correct with alternating order. One default-detected single-dangling observation measured 31.14 ms detach+1000ms load. In the single-dangling, full-replay, frontier comparison of three repetitions per arm, median cold load was **1775.65 ms** fixed versus **1853.38 ms** before. Every before sample showed the characteristic extra full-transcript stream; fixed samples used only bounded 64 KiB/256 KiB reads at the root and recorded zero extra full-stream reads. Target identity, exactly one `completed / reconstructed_from_transcript` terminal, equivalent goal/api history, replay bounds, and later continuation were retained. These are three generated corpus samples per cell, with fresh daemon/session processes, not an OS page-cache drop, a statistically proven global p95, or evidence for the original 221 MiB production session.

The review corrective changes are bounded to the two objectives: timer/cap admission correctness, reattachment/portable-workspace safety, and shared reconciliation-candidate ownership. Unrelated global script red tests are reported in the local verification record rather than hidden as a green global-suite claim; pressure-helper classifications and lifecycle/member choices have targeted independent tests. Formal verifier workflow `wf_33cd7daf142da589` did not finish and must not be represented as clean verifier approval. After-fix evidence is the current unit suites, produced CLI bundle, and test-engineer behavior verification.
