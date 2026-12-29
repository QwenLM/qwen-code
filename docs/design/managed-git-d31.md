# D31: Supervised public GitHub Clone

[English](managed-git-d31.md) | [简体中文](managed-git-d31.zh-CN.md)

## Boundary

`WorkspaceGitClone` already creates a private directory and verifies publication. Before this slice it lacks an executor. `WorkspaceGitCloneJobs` scans authorized queued jobs; SQL claims arbitrate replicas only when one clone-capable replica owns a creation root. D30 owns factory and Bean registration. No general probe, credentials, private repositories or fallback.

## Limits

A replica crash leaves its `running`/`cancelling` job without a witness for operator reconciliation. `failed` and `blocked` jobs keep their checkout on disk, so capacity needs monitoring. One scheduled thread runs one clone at a time per replica, so a queued clone waits behind a slow one; run one instance per authorized tenant and actor.

## Execution

`LinuxGitCloneSupervisor` binds the existing empty leaf and parent identities on a dedicated size-capped filesystem. Require a pinned read-only image, isolated network, operator-attested GitHub-only relay and one-shot cgroup. `esbuild.config.js` bundles `packages/serve/src/managed-git/clone/worker.ts` separately as `dist/clone.mjs`. Only anonymous GitHub HTTPS is accepted. The worker resolves the default branch with `ls-remote --symref`, fetches only that branch, sets `refs/remotes/origin/HEAD` and a single-branch `remote.origin.fetch`, then pins the fetched commit before checkout; the repository's sandbox image ships Debian bookworm's git 2.39, which has no `followRemoteHEAD`. It returns that commit as `data.head` in the versioned reply. `WorkspaceGitCloneChannel` binds isolation before dispatch and returns the expected HEAD to the Runner only after verified exit. Progress is not publication. Unknown stop blocks reuse.

## Acceptance and open dependencies

Local synthetic TLS fixtures must demonstrate HEAD equality, cancellation, target checks and rejection of redirects, authentication and unsafe trees. Git output is capped at 8 MiB, so trees too large to list fail closed. Java tests cover target binding, framing, scheduling and publication; deployment attestation and the real launch belong to D30 and D34. Before enabling, D30 must verify deployment isolation, relay destination and hard capacity, wire Clone-only proof verification and validate on Linux; socket identity alone cannot attest routing.
