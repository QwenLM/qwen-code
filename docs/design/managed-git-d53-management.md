# D53: LOCAL Clone management subscription

[English](managed-git-d53-management.md) | [简体中文](managed-git-d53-management.zh-CN.md)

## Trust boundary

[D48](managed-git-d48-wiring.md) needs synchronous first delivery. A data socket proves neither the manager nor policy. `CloneManagement` in server config is package-private, one use per side and role (server or [relay](managed-git-d46-relay.md)), with no registration or API change. The manager itself must bind and hand its own fresh dedicated Linux filesystem listener to `serve` in the same process. Never inherit, delegate or reuse it. The launcher owns pathname removal after confirmed shutdown. Pin root manager, distinct non-root client with dedicated primary group, root-owned 0660 socket, device/inode and protected root ancestors independently on both sides. Check JDK `SO_PEERCRED` before application traffic. Require unique local account mapping, exclusive identities, no extra ACLs, namespace ambiguity, queued clients, FD copies, Worker access or suspend.

Credentials do not identify a process image or instance. Protected deployment must independently attest both processes and endpoint ownership. On every request the manager's mandatory authority must independently verify that exact inventory, active exclusive reconciled ownership and generation, relay state, real listener FD, immutable Worker and enforced github.com:443-only policy including default deny. Return only remaining authorized nanoseconds; unknown means deny. Never derive authority from wire fields. No provider ships here; keep disabled.

## Exchange and termination

Single flight: compare an exact bounded binary template built independently (version, role, all D45 fields in record order via Java modified UTF and long generation, consecutive positive long sequence), then a fresh UUID challenge. Response repeats that request plus a long TTL (positive, at most 30 s). No wire lengths drive allocation. Correlation is not authentication. Measure from local pre-send nanoTime, never transmit ticks. Renew halfway through remaining time or within 1 s. Independent watchdog bounds startup and each exchange to 5 s and never extends an old deadline while waiting. EOF, timeout, drift, revoke or failure closes the channel permanently. Use bounded local callbacks and local filesystems; JVM scheduling and blocked native operations require independent host supervision.

## Acceptance and handoff

`CloneManagementTest` and isolated Linux tests must demonstrate peer and replay refusal, synchronous renewal, loss and cleanup. Not run. D54 must coordinate relay-first readiness, bilateral termination including local lease failures, external traffic cutoff and confirmed drain. Closing a handle is not drain evidence; D48 callbacks do not acknowledge adoption. D51 SQL fencing and trusted deployment remain separate. No same-generation restart.
