# S5.5c-3 · Managed Worker sharing and reclamation

[中文](managed-worker-reclamation.zh-CN.md)

**Two Workspaces shared one physical Worker in each scenario. Unregistering the last Workspace did not always stop the process.** In the original pool, the Worker was still alive 65.005 seconds after the last slot was removed. After takeover, the last unregister explicitly requested closure if empty. Neither exit demonstrates automatic idle reclamation.

## What happened to the shared Worker

The test ran each scenario once on Linux at [607147cd423e32f588bad388e8bdaeb0f8d552b7](https://github.com/QwenLM/qwen-code/commit/607147cd423e32f588bad388e8bdaeb0f8d552b7). It used a real `managed-runtime-worker`, two synthetic Workspaces A and B, and a separate durable store per scenario. Within each scenario, both registrations shared an endpoint. Their process handles and the Worker's HTTP events matched on PID and process start ticks, not just PID. Count that process once when attributing memory.

- **Original pool.** Neither unregister requested `closeIfEmpty=true`. After A retired, `trimIdleWorker` left B running. After B retired, the test deliberately withheld trim for the observation window below. It then explicitly trimmed the empty Worker and observed exit **20 ms after starting trim**.
- **After takeover.** The original provisioner closed with both slots occupied. The Worker survived and a new provisioner reconciled both registrations as `READY`. Both unregisters requested `closeIfEmpty=true`. A's removal spared B. After B's removal, the test observed exit **16 ms after the final `stopDrained` returned**, without a separate trim. The Worker schedules this requested close only when no slots are active, closing or registering.

These intervals have different starting points and measure when exit was observed, not exact exit times or comparative performance. Both exits were confirmed before final provisioner shutdown; host cleanup checks found no remaining test processes. Takeover did not restart the JVM or the service.

## Original pool after the last unregister

The test collected 66 non-atomic `smaps_rollup` samples about 1 second apart without issuing further Worker requests. Time starts when the final `stopDrained` returned.

| Elapsed      |     RSS (KiB) |   PSS (KiB) |
| ------------ | ------------: | ----------: |
| First sample |        119040 |       49080 |
| 60 s         |        119048 |       48956 |
| 65 s         |        119048 |       48870 |
| Range        | 119040–119048 | 48692–49697 |

The 65-second window does not establish permanent residency, an idle timeout or a memory leak. Time after service shutdown is not part of this window.

## What release means here

1. **Session.** `activateWorkspace(false)` closed the fixed-profile Session gate. Each scenario recorded 3 successful release responses. This was not deletion through the public Session API.
2. **Binding.** With a durable store, confirmation still succeeded after `provisioner.release()` and A remained `READY`. This call alone did not prove a Broker transition to `RELEASED`.
3. **Workspace slot.** The fixture supplied `DRAINING` records to `stopDrained` and verified receipts and local `RETIRED` state. This removed Worker contexts, not Workspace directories. After A retired, B remained `READY` and a fresh Session read B's file on the same process.
4. **Process.** At the measured revision, only the Broker's `idleOnly` path calls trim after persisting `RELEASED`; the regular drain overload defaults to false. Trim explicitly stops an empty Worker with `process.destroy`, not a timer. The fixture did not call the public resource-release API or exercise Broker database transitions; it therefore did not measure that API's latency.

## Evidence limits

The isolated, loopback-only fixture drove tools directly without a model service. Java assertions checked that reads using the same Session ID and filename in A and B returned only the respective marker, then checked B again after A retired. The observer recorded 40 HTTP completions (19 original, 21 after takeover), all status 200. Its allowlist covered V1, V3 and V4, **not the V2 execute route** used by these reads. The initial HTTP execute-count check therefore failed. A corrected scoped check confirmed the absence of execute samples; raw data were unchanged. The read results rely on Java content assertions and phase records, not independent HTTP execute traces.
