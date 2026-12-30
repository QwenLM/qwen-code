# D54: LOCAL Clone coordination

[English](managed-git-d54-coordination.md) | [简体中文](managed-git-d54-coordination.zh-CN.md)

## Gap and trust

[D53](managed-git-d53-management.md) authenticates peers, not adoption or exit. `CloneCoordination` is a package-private, unregistered adapter per process and generation. Protected code pins the complete binding and role endpoints independently. Keep disabled: there is no trusted host provider. No new wire protocol, settings, SQL or Spring import.

The supervisor must independently observe the pinned process, generation, actual lease and selector loop, not client claims. Each probe is a fresh local object scoped to binding, role and fact. Evidence must reference that exact probe, independently match binding, role and fact, and carry a local JVM nanoTime sample taken during this call. Never echo input as authority. This correlates evidence, not authentication. Bound observations by the D53 exchange budget. Require continuous supervision, initially frozen admission and independent fail-stop on loss or hang, even across manager death. Stop signals must be local, nonblocking and independently dispatched; permanent freeze dominates concurrent or delayed admission across processes.

## Sequence and loss

Use paired manager listeners with the existing D53 authority on every round. Start the relay client first after exclusive acquisition. Feed its local lease before running the listener. Only issue to the server after relay issuance and independent adoption and loop checks. The [D48](managed-git-d48-wiring.md) server adapter requires synchronous delivery, local lease acceptance, independent server adoption and fresh relay checks before conditional admission. The supervisor must atomically recheck both live roles and ownership when admitting, reject queued clients and fence all work and data entrances. Schedule startup within D53 deadlines; no retry in place.

Loss seals issuance locally, requests permanent host freeze, bilateral revocation and independent cutoff, and closes management channels. No atomic broadcast is assumed. D48 detaches handles under lock and releases outside; local failures must not wait on I/O in a transaction. Late registration cannot resurrect a closed lease. External cutoff includes both stream directions, new dials and listener copies. Separately observe cutoff and domain exit for each role, including writers. Neither elapsed time, callback completion nor handle release proves either fact.

## Acceptance and handoff

`CloneCoordinationTest` and D48 regressions must reject stale, incomplete and racing evidence, verify ordering and reentry, then isolated Linux tests must demonstrate real cutoff and process exit. Not run. Even complete host evidence never unlocks. D52 owns exclusivity, SQL transaction drain and reconciliation; no interface assumed. Deployment must supply the supervisor, real FD and process observations and crash containment before integration.
