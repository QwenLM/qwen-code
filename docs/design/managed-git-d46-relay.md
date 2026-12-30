# D46: LOCAL Clone host relay

[English](managed-git-d46-relay.md) | [简体中文](managed-git-d46-relay.zh-CN.md)

## Boundary

The Worker terminates CONNECT. `CloneRelay` in server config is a single-use data loop for a separate trusted Linux process, not a proxy endpoint, Bean or launcher. It admits a TLS ClientHello prefix, not HTTP, and passes opaque bytes without credentials or TLS termination. The prefix cannot authenticate a destination, repository or method. Keep the immutable anonymous Worker and Git certificate and hostname checks. No public listener, DNS, fallback or client routing.

## Deployment and withdrawal

1. Leave disabled without a trusted adapter. Give the unprivileged relay exclusive ownership of a pre-bound root-owned Unix stream (0660, dedicated group, protected root ancestors, bounded backlog, no inherited duplicates). Verify the actual FD, mount, canonical path and dev:ino, supervisor visibility, image and dedicated non-root Worker user/group. Require local unambiguous OS identities, no shared UID, ACL grants or queued clients before activation.
2. Pin one approved public IPv4 for `github.com:443` and the peer independently at startup under the attested D45 policy digest. Enforce default deny externally, including IPv6 and alternate destinations on shared addresses. Supply `InetAddress.getByAddress("github.com", approvedBytes)` without resolution. Neither the label nor a public address is authorization. Refuse ambiguous mapping. The manager must continually verify these facts and the live process; no trusted channel or enforcement ships here.
3. Supply a **separate** [D45](managed-git-d45-egress.md) lease with the exact startup binding and frozen settings. Install fresh authenticated proof before `run`, renew in this JVM even when idle. D48 owns adapter and restart fencing; no new wire protocol. On disconnect, drift, suspend or withdrawal freeze admission and issuance, revoke both leases, wait for relay exit and publication drain. Externally block egress and stop a stalled process; never infer stop from lease loss. Reconcile old jobs and require a new instance and higher generation before replacement.

## Limits and acceptance

One nonblocking loop checks authority before admission, connect and forwarding and polls idle streams every 50 ms (not a real-time guarantee). Eight sessions, two 16 KiB buffers each, 5 s connect, 30 s idle and 10 min lifetime. EOF propagates after buffered writes; loss of authority tears down both directions. `CloneRelayTest` covers local decisions and stream behavior. Pending isolated Linux acceptance: protected listener and policy substitutions, synthetic TLS slow half-close, saturation, expiry and revocation during transfer, no new access and no leaked descriptors. No D47 capacity or Spring changes.
