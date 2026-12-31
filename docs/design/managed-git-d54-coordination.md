# D54: LOCAL Clone coordination

[English](managed-git-d54-coordination.md) | [简体中文](managed-git-d54-coordination.zh-CN.md)

## Gap and trust

[D53](managed-git-d53-management.md) authenticates peers, not adoption or exit. `CloneCoordination` is a package-private, unregistered adapter per process and generation. Protected code pins the complete binding and role endpoints independently. Keep disabled: there is no trusted host provider. No new wire protocol, settings, SQL or Spring import.

The supervisor must independently observe the pinned process, generation, actual lease and selector loop, not client claims. Each probe is a fresh local object scoped to binding, role and fact. Evidence must reference that exact probe, independently match binding, role and fact, and carry a `System.nanoTime()` sample from this JVM's local clock taken during this call (`sampledNanos` within the call window, under 5 s). Never echo input as authority. This correlates evidence, not authentication. Require continuous supervision, initially frozen admission and independent fail-stop on loss or hang, even across manager death. Local sealing, channel close and local lease revoke happen synchronously; external supervisor stop signals are dispatched independently on separate virtual threads so a blocked signal never starves the others. Permanent freeze dominates concurrent or delayed admission across processes.

## Sequence and loss

Use paired manager listeners with the existing D53 authority on every round. Relay issuance is gated only on local non-sealed state and positive remaining authority, so relay sequence 2 can renew before the data loop starts. Only server issuance requires prior relay issuance plus independent relay adoption and loop-ready checks; a failed server issue seals the generation. The [D48](managed-git-d48-wiring.md) server adapter requires synchronous delivery and local lease acceptance, independent server adoption, fresh relay checks and conditional `ADMITTED` before returning its handle. The supervisor must atomically recheck both live roles and ownership when admitting, reject queued clients and fence all work and data entrances. Schedule startup within D53 deadlines; no retry in place.

Loss seals local issuance, synchronously closes both management channels and runs local lease revocation before returning, then dispatches host `freeze`, relay and server `revoke` and `cutOff` independently without waiting on external I/O. D48 detaches handles under lock and releases outside, and `subscription.close()` closes the management socket synchronously before ownership release. No atomic broadcast is assumed. Late registration cannot resurrect a closed lease; attach and seal serialize so a registered local callback is never lost. External cutoff includes both stream directions, new dials and listener copies. Separately observe cutoff and domain exit for each role, including writers. Neither elapsed time, callback completion nor handle release proves either fact, and `hostStopped()` only reports host cutoff and exit, never SQL drain or permission to advance generation.

## Process wiring

One instance per process and generation. The manager process binds both management sockets itself and calls `serve(RELAY, managementListener, authority)` and `serve(SERVER, managementListener, authority)` concurrently on separate threads. Each `serve` blocks for the life of that link and seals the pair on return. Management listeners bind `Endpoint.path`; `runRelay(target, dataListener)` instead takes the relay data listener bound to `binding.socket()`. The relay process instance only calls `runRelay` once; the server process instance is passed as `AuthenticatedManager` to D48 `CloneAuthorization` and only serves `subscribe`/`close`. Never call more than one role entry on one instance; a second `attach` seals and refuses.

## Acceptance and handoff

`CloneCoordinationTest` covers relay renewal before loop-ready, refusal on stale, mismatched or incomplete evidence, loss during authority callbacks, independent cutoff/exit facts, a blocked `freeze` with synchronous local close and lease revoke, `attach` racing `close()`, and server adoption vs delivery. Local and isolated Linux focused suites pass. Even complete host evidence never unlocks. D52 owns exclusivity, SQL transaction drain and reconciliation; no interface assumed. Deployment must supply the supervisor, real FD and process observations and crash containment before integration.

Upstream handoff: D54 minimally adjusts parent D53 `CloneManagement.close()` so `active` socket close and `first` release precede `revoke.run()`, and concurrent or later `close()` callers still close `active` while the first disconnect callback runs. Keep this close-before-callback ordering if merging D53 updates into this file.
