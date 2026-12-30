# D45: LOCAL Clone egress lease

[English](managed-git-d45-egress.md) | [简体中文](managed-git-d45-egress.zh-CN.md)

## Scope and authority

A listening Unix socket proves no upstream policy. `CloneEgressLease` in server config implements `ManagedGitCloneConfiguration.CloneEgress` without registering a Bean. The existing grant still needs independent capacity and supervisor checks. No public API, setting or default route changes.

Only a trusted deployment adapter may feed this object, and it must live in the same `server` config package because the type and its records are package-private. Pin a protected startup binding independently of the proof: tenant, actor, Worker version and SHA-256, canonical socket path and decimal dev:ino, local machine and boot IDs (same sources as the supervisor), unique service instance, approved policy SHA-256 and positive authorization generation. This class cross-checks only the frozen `git-clone-sha256`; it compares every other binding field against the delivered proof and never reads the supervisor. The lease requires an absolute, already-normalized socket path and checks the decimal format of `dev:ino`. The supervisor verifies the canonical path and the unsigned `dev:ino` values. The adapter, not this class, must derive host, boot, socket and policy identity from the protected sources. The supervisor separately checks the actual immutable Worker, host, mount and listener. The five arguments cannot establish the other identities.

## Lifecycle

The manager must attest exclusive anonymous github.com:443 routing, effective default-deny policy, live approved relay and listener FD. A separate mutually OS-authenticated local channel must verify fresh challenges before delivering `Proof`; this in-memory type is not a wire format or authenticator. Never synthesize proof from options, socket health or request data.

`renew` installs a matching immutable proof with strictly increasing positive sequence. The adapter records the local monotonic challenge tick when it sends the challenge, never on receipt, and must use this JVM's clock basis; it also caps the TTL at its remaining manager authority. This class enforces only equality, the increasing sequence and tick, and a 30-second ceiling on this JVM's monotonic clock. Expiration is observed on the next check; there is no timer. Do not transmit JVM ticks. Refresh before expiry even when idle. `githubOnly` checks locally without I/O. Missing, late, future, reordered or mismatched evidence, clock failure, expiration or explicit `revoke` permanently closes this instance.

That includes the eager checks during bean creation: the grant's check and, when workspace creation is enabled, the channel bean's recheck. The adapter must install a live proof before those beans are evaluated; otherwise the instance closes, Clone stays off, and a restart with a valid proof is required. If the second check fails or the proof expires between them, the channel and jobs beans stay null until restart, and every clone operation, including status and cancel, is denied. No hot enable. The adapter must revoke immediately on disconnect, drift or verification error and invalidate on suspend if its clock excludes sleep. This class logs nothing and exposes no reason; the adapter must treat a denial as terminal and report it from its own state.

## Boundaries and acceptance

D46 must independently enforce deadlines and cut existing streams; D47 supplies capacity. D48 owns trusted integration and restart fencing: freeze issuance and admission, revoke, close streams and drain publications before changing policy. Require a fresh instance and higher generation after reconciling old queued/running jobs. No durable generation fence, per-job revocation or atomic SQL commit cutoff here. Cancellation, stop evidence and retry remain unchanged.

`CloneEgressLeaseTest` covers real grant and scan decisions with synthetic evidence: first-proof mismatch, null and clock-failing renewals, every binding field, malformed baselines, expired and replayed proofs, the 30-second boundary, irreversible revocation, and dispatch while live. Acceptance still needs offline Linux tests with the real manager, relay, supervisor, Worker and MySQL, including loss during transfer and publication. Channel protocol and deployment enforcement remain open; until then leave Clone disabled.
