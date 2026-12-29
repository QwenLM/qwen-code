# D28: Fenced Workspace Git operations

[English](managed-git-d28-ops.md) | [简体中文](managed-git-d28-ops.zh-CN.md)

## Gap and scope

[D20](managed-git-d20-fence.md) excludes other writers and [D21](managed-git-d21-access.md) authorizes a checkout. Neither proves what a worker changed. D28 adds internal persistence orchestration only: preview, refs, stage, unstage, commit, branch creation and switching, and remote addition, replacement and removal. No routes, worker implementation, clone, migration or automatic recovery.

## Decision

`WorkspaceGitMutationsWire` validates closed requests and replies, hashes canonical input via the caller and strips routing fields before worker calls. An explicit `workspace_git_unsupported` refusal (409) from a read's `Runner.inspect` stays `409 workspace_git_unsupported`; malformed replies and other runner failures stay 503. `WorkspaceGitMutations` authorizes before V15 admission, including replay. Reads recheck before returning a target. Preserve retryable access refusals such as `workspace_busy` before admission and on read recheck. A busy replay does not release a blocked operation's fence or dispatch again. Writes bind intent to physical storage, common repository and worktree. A repeated success returns only the version and head as data; a changed digest cannot reuse the request ID.

Before acquiring the fence, `Runner.begin(operationId, generation, host, target)` opens a fresh thread-bound witness. Validate the operation, generation, host and boot, the witness-minted 32-digit lowercase hexadecimal execution ID and absence of isolation. Only this identity goes into the journal, dispatch and stop proof. Never reconstruct a witness from stored data. The separate fence token is only for holder checks and release.

Claim and fence acquisition share a transaction. Always end the original attempt on the same thread, including validation and commit failures. Rollback leaves a pending entry that requires a fresh attempt; loss of a successful commit acknowledgement leaves the running entry fenced without dispatch. Outside SQL transactions, inspect versions under the exact holder. Persist read-only before/intended predictions, recheck authorization and record isolation before a single dispatch. Plans may change only the operation's owned snapshot fields: `index` for stage/unstage, `head` and `refs` for commit, `refs` for createBranch and `config` for remote writes; `switchBranch` requires a changed symbolic ref. Rejected plans fail before dispatch with verified non-dispatch evidence. The trusted Runner must recheck capabilities before reservation and versions at write time.

A reply cannot prove termination. Require independent journal verification of `notDispatched` before early failure or `exited` for the sealed tree before observing actual state. Recheck the holder around observation. Only matching success and intended state, or explicit refusal and unchanged state, allow atomic settlement and release. Uncertainty retains exclusion, even if persistence fails and the row remains running. This can require manual reconciliation.

## Protocol and integration

Match D23 at admission and on worker replies. Count Unicode code points for commit messages (8,192), identity names (128) and index paths (1,024). Preview, stage, unstage and journal admission share `indexPath`; legacy Git reads still count UTF-16 units. Reject malformed strings and whitespace-only messages, branch labels and upstreams, including non-breaking spaces and BOM. Only refs reads allow dotted remote names up to 254 characters without `..`; remote writes keep the strict 64-character grammar.

D20 and D21 bind the same context digest, physical storage, common repository, checkout, operation, generation and fence token. A transient access failure before admission is retryable; after claim it cannot bypass stop verification. D29b does not dispatch `switchBranch` and treats worker conflicts after dispatch as uncertain. Production wiring must supply exclusive-writer checks and an independent stop verifier.

## Acceptance

Run `WorkspaceGitMutationsTest` and `WorkspaceGitMutationsMySqlIT` on H2 and MySQL 8.4. Verify single dispatch, replay denial after revocation, plan ordering, no observation without proof and retained ownership after lost replies. D29/D30 supply real adapters; D32 must validate process isolation separately. No open schema decisions.
