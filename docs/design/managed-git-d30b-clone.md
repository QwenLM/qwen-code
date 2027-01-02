# D30b-2: Optional managed Clone

[English](managed-git-d30b-clone.md) | [简体中文](managed-git-d30b-clone.zh-CN.md)

## Boundary

Connect [D31](managed-git-d31.md) through the [local wiring](managed-git-d30b-local-wiring.md) job interfaces only. Neither family requires the other. No new route, credential, schema, session grant or checkout operation. Only anonymous public GitHub HTTPS into a newly reserved directory is eligible.

## Admission and execution

Require exclusive Linux `local-process`, a Broker `cgroup-root`, a separate `git-cgroup-root` for Git supervision, read-only `private-rootfs` and a dedicated creation root. Under `provider-options`, set exact `git-clone-tenant`, `git-clone-actor`, `git-clone-version` (bundled worker), `git-clone-relay` (absolute Unix socket), `git-clone-relay-id` (decimal device:inode), `git-clone-sha256` (64 lowercase hex digits) and `git-clone-max-bytes` (positive, 1–18 decimal digits, no leading zero).

Trusted deployment beans must independently confirm live caller authorization on that relay restricted to `github.com:443` and an enforced hard limit on that physical root. No defaults. Socket identity and free space alone are insufficient. Checks must be bounded and local even inside publication transactions. If trusted checks fail during startup wiring, Clone stays off for that process and requires a restart to enable. Enforce continuously between polls; withdraw old grants before changing deployment. Recheck on admission, queue scan, claim, cancellation polling and publication. Revocation requests cancellation, never proves exit.

The cgroup shell consumes `start\n` before exec. The worker emits `workspaceGitClone:1\n` on stderr and reads JSON, not a second gate. The same channel supplies job execution and Journal verification. Never substitute checkout evidence or publish without verified exit and matching HEAD.

## Acceptance (pending)

Test neither, either and both families. Deny missing, stale or throwing attestations; revoke during execution and require no publication. Check isolated Linux startup with synthetic TLS and MySQL recovery; no public traffic. Without trusted deployment beans Clone stays off.
