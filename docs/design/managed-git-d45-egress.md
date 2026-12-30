# D45: LOCAL Clone egress lease

[English](managed-git-d45-egress.md) | [简体中文](managed-git-d45-egress.zh-CN.md)

## Scope and authority

A listening Unix socket proves no upstream policy. `CloneEgressLease` in server config implements `ManagedGitCloneConfiguration.CloneEgress` without registering a Bean. The existing grant still needs independent capacity and supervisor checks. No public API, setting or default route changes.

Only a trusted deployment adapter may feed this object. Pin a protected startup binding independently of the proof: tenant, actor, Worker version and SHA-256, canonical socket path and decimal dev:ino, local machine and boot IDs (same sources as the supervisor), unique service instance, approved policy SHA-256 and positive authorization generation. Use the same frozen settings as the factory for the Worker digest and the five grant arguments. The supervisor separately checks the actual immutable Worker, host, mount and listener. The five arguments cannot establish the other identities.

## Lifecycle

The manager must attest exclusive anonymous github.com:443 routing, effective default-deny policy, live approved relay and listener FD. A separate mutually OS-authenticated local channel must verify fresh challenges before delivering `Proof`; this in-memory type is not a wire format or authenticator. Never synthesize proof from options, socket health or request data.

`renew` installs a matching immutable proof with strictly increasing positive sequence. Start the local monotonic interval at challenge send, never receipt; cap it at 30 seconds and at the manager's remaining authority. Do not transmit JVM ticks. Refresh before expiry even when idle. `githubOnly` checks locally without I/O. Missing, late, future, reordered or mismatched evidence, clock failure, expiration or explicit `revoke` permanently closes this instance. The adapter must revoke immediately on disconnect, drift or verification error and invalidate on suspend if its clock excludes sleep. No hot enable.

## Boundaries and acceptance

D46 must independently enforce deadlines and cut existing streams; D47 supplies capacity. D48 owns trusted integration and restart fencing: freeze issuance and admission, revoke, close streams and drain publications before changing policy. Require a fresh instance and higher generation after reconciling old queued/running jobs. No durable generation fence, per-job revocation or atomic SQL commit cutoff here. Cancellation, stop evidence and retry remain unchanged.

`CloneEgressLeaseTest` targets real grant, channel and scan decisions with synthetic evidence, identity substitutions, expiry and irreversible revocation. Acceptance still needs offline Linux tests with the real manager, relay, supervisor, Worker and MySQL, including loss during transfer and publication. Channel protocol and deployment enforcement remain open; until then leave Clone disabled.
