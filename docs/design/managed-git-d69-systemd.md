# D69: Dedicated Linux LOCAL Clone units

[English](managed-git-d69-systemd.md) | [简体中文](managed-git-d69-systemd.zh-CN.md)

## Status and scope

**Reference only. Clone stays off.** The three `*.service.example` files in [clone-systemd](../../packages/managed-agent-server/clone-systemd/) are outside `distribution/`, without installation targets or socket activation. They reject direct starts and use only `/usr/bin/false` with `Type=notify`: even a dependency start cannot signal readiness. No production executable, activation target or guard unit is supplied. Do not install, rename or patch these examples into service.

The existing server uses `KillMode=process` so a persistent Broker can adopt surviving Runtime Workers. Harness uses `mixed`. Neither unit, its upgrade path nor the reference package changes. A sidecar observing the shared JVM cannot isolate its writers. Require a dedicated SERVER that owns dispatch, writes and publication, not the existing server or an experimental binary.

## Preconditions and order

1. A trusted launcher must verify immutable images, host, boot, instance, full binding and a fresh generation (`%i` is only a label). Require a dedicated catalog, one tenant and actor, and a private [D47](managed-git-d47-capacity.md) partition. Exclude other writers. An independent witness and default-deny enforcement outside `qwenclone.slice` must already be live. `qwen-clone-guard@%i.service` names this **missing** dependency, not an implementation. Start closed. Permanently exclude old writers and reconnects, drain database sessions including publication commits, and reconcile disk and SQL through [D52](managed-git-d52-drain.md) before granting ownership. No overlap or reuse, even after failed startup.
2. Start MANAGER, RELAY, SERVER in that order. `Requisite` checks without pulling in a predecessor; `After` orders concurrent jobs. Neither supervises continued health. The root manager must freshly bind both protected [D53](managed-git-d53-management.md) sockets itself for distinct non-root identities and primary groups. Its future readiness must mean listeners prepared, not completed subscriptions. Relay readiness must not wait for SERVER. Fit both subscriptions within the D53 5 s startup limits or seal. A unit state or notification is not a lease.
3. Independently track process and connected FD ownership after listener closure. Require exclusive ownership and actual egress restricted to `github.com:443`. Follow [D54](managed-git-d54-coordination.md): observe relay adoption and loop progress before server issuance, then server adoption and relay recheck. Only the gate can atomically admit after checking both roles, policy, ownership, deadline and permanent freeze. Missing evidence denies admission.

## Freeze and stop

On planned stop, loss, timeout or drift, permanently freeze issuance, work, publication and reconnects first. Revoke both roles and cut new and existing traffic in both directions, including listener copies and queued work. Enforcement must expire independently even if the manager dies or the supervisor stalls. No stop hook or ordering edge guarantees this.

After freeze, request SERVER, RELAY, MANAGER shutdown in reverse order. `KillMode=control-group` targets only each dedicated service subtree, never ordinary Workers. Require continuous cgroup v2 custody including all Clone writers, no migration or refill, and witnessed recursive emptiness. A main PID exit, inactive unit or empty group alone cannot exclude external FD copies. Require fresh `CUT_OFF` and `EXITED` separately for both roles; fence the manager too. Keep the external guard beyond teardown. Missing proof means unconfirmed: retain isolation, no cleanup or takeover. Even four facts do not prove SQL drain. `Restart=no` is not a generation fence; replacement, rollback and reboot require a new authenticated handoff.

## Acceptance and open work

`node --test scripts/tests/managed-clone-systemd.test.mjs` checks the static contract and separation from shipped units. It does not run systemd. Production launchers, readiness protocol, independent cutoff deadlines and continuous custody remain unproven. Before integration on isolated Linux, verify startup refusal without prerequisites, stalled roles, manager death under traffic, retained FDs and descendants, late admission after freeze, in-flight commits and refusal of same-generation restart. Ordinary Broker restart must still preserve its Workers.
