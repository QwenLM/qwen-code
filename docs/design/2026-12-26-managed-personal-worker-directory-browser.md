# Managed Personal Worker Directory Browser

[简体中文](2026-12-26-managed-personal-worker-directory-browser.zh-CN.md)

## Status

Proposed for implementation on 2026-12-26.

## Problem statement

The Managed Web Shell workspace-creation dialog can browse local directories, but a Personal Worker workspace can only be created from the separate compute-nodes management card. The dialog therefore creates a workspace on the Managed Agent host even when an online Personal Worker is available.

Personal Workers already expose directory probing and external workspace registration, but they do not expose bounded child-directory listing. The Managed Web Shell also needs a same-origin authenticated route: browser code must not receive or forward the Worker Gateway management token.

## Current state

- `packages/cli/src/worker/personal-worker-agent.ts` supports `PROBE_DIR` and `REGISTER_STORAGE`.
- `packages/worker-gateway` exposes `/v1/personal-workers/probe-directory` and `/v1/personal-workers/workspaces`, but no directory-list operation.
- `packages/web-shell` has `WorkerWorkspaceBindDialog`, which accepts a path and probes it, but it is not part of the main Managed workspace-creation dialog.
- `packages/serve/src/managed-local-worker-management.ts` already proxies the allowlisted same-origin Personal Worker routes (`GET /nodes`, `POST /probe-directory`, `POST /workspaces`, etc.) with loopback, front-door bearer, and server-side header injection, but does not yet allow `POST /v1/personal-workers/list-directory`.
- Java Managed Agent workspace contracts remain local/SSH-oriented and do not need to change for Personal Worker external storage.

## Goals

1. Add a bounded, immediate-child directory-list operation to the Personal Worker protocol.
2. Expose the operation through the Worker Gateway with tenant and actor isolation.
3. Proxy only the required Personal Worker management routes through the authenticated Managed Web front door.
4. Add a Personal Worker location to the main Managed workspace-creation dialog.
5. Let users select an online node, browse its allowed roots and child directories, select a directory, and register it as a Managed workspace.
6. Preserve manual path entry and directory probing when directory browsing is unavailable.
7. Keep secrets server-side and preserve idempotent workspace creation across ambiguous retries.

## Scope boundaries

- Do not change the Java public OpenAPI contract or SSH runtime-node contract.
- Do not return files, file contents, sizes, timestamps, symlink metadata, or arbitrary filesystem metadata.
- Do not create a generic browser-to-upstream proxy.
- Do not make workspace creation depend on the new listing operation; `REGISTER_STORAGE` remains authoritative.
- Do not expose `X-Qwen-Management-Token`, tenant identifiers, or actor identifiers in `/managed/boot`.
- Do not add automatic node placement; the user explicitly selects a Personal Worker node.

## Proposed solution

### Worker protocol

Add `LIST_DIR` to `RelayKind` and to `PersonalWorkerAgent.handleRequest()`. The request body is `{ path }`. The worker first evaluates the requested path with the existing `evaluateDirectoryAccess()` policy. For an allowed directory it returns the canonical path, immediate child directories, and a truncation flag:

```json
{
  "exists": true,
  "isDirectory": true,
  "allowed": true,
  "canonicalPath": "/Users/alice/Work",
  "directories": [
    { "name": "repo", "canonicalPath": "/Users/alice/Work/repo" }
  ],
  "truncated": false
}
```

The worker returns an opaque denied result for paths outside configured roots. Every child is resolved with `realpath` and checked against the same allowed roots. Symlink children escaping the roots are omitted. The operation returns at most 256 directories and sets `truncated: true` when more exist. New workers advertise `files/list-dir/1`; existing `files/1` remains valid.

### Worker Gateway

Add `POST /v1/personal-workers/list-directory` and the node-scoped equivalent. The Gateway:

- requires the caller's tenant and actor context;
- requires an owned active, online node;
- sends only `{ path }` in a `LIST_DIR` relay request;
- validates the response shape and canonical paths;
- maps unsupported or malformed worker responses to deterministic errors;
- preserves existing cross-tenant/cross-actor 404 behavior.

The browser client adds `listDirectory(nodeId, path, signal)`. A missing route on an older Gateway is treated as unsupported, not as a fatal workspace error.

### Managed Web front door

Extend the existing same-origin allowlist in `packages/serve/src/managed-local-worker-management.ts` to accept `POST /v1/personal-workers/list-directory` alongside `POST /v1/personal-workers/probe-directory`, projecting only `{ nodeId, path }`.

The route inherits all existing front-door protections: loopback peer and host enforcement, front-door daemon bearer authentication, server-side `X-Qwen-Tenant-Id` / `X-Qwen-Actor-Id` / `X-Qwen-Management-Token` injection, `redirect: 'error'`, bounded 64 KiB request / 1 MiB response JSON handling, token-reflection rejection, and `Cache-Control: no-store`. No Gateway credentials are added to `/managed/boot`.

### Main workspace dialog

`WorkspaceBindingCreator` obtains an optional Personal Worker client from the Managed provider. When available, the create dialog renders a single unified location selector (`WorkspaceExecutionTargetSection` with **This machine (Local)** vs **Remote Worker node** and its node list, integrating #22633; the earlier standalone `managed-workspace-location-select` picker was replaced on merge so two location selectors never render together). The browser below mounts inside that target section's remote-worker block. Selecting a node:

1. initializes the browser at the first `allowedRoot`;
2. calls `LIST_DIR` for that root;
3. shows immediate child directories and a breadcrumb/current-directory control;
4. uses canonical paths returned by the worker rather than client-side path joining;
5. retains manual path entry and `PROBE_DIR` fallback when listing is unsupported.

The selected Personal Worker path is stored in the pending workspace operation with the same idempotency key used for retries. Creation calls the existing Gateway workspace registration route. On success, the dialog refreshes the Java workspace binding and only selects the workspace after the Managed Agent reports it as an active, session-creatable workspace.

## Design decisions and rationale

### Same-origin proxy instead of browser Gateway credentials

The browser already has a daemon bearer and the front door owns tenant/actor identity. Passing a management token to Web Shell would make a control-plane credential part of browser state. A route allowlist in `packages/serve` preserves the existing trust boundary and works for both Managed-only and dual-path local Managed deployments.

### Immediate directories only

The dialog needs navigation, not a file manager. Returning only directories minimizes disclosure and response size. Canonical paths avoid platform-specific path-joining bugs, especially on Windows.

### Capability plus HTTP fallback

Protocol version 1 remains compatible because `LIST_DIR` is additive. New workers advertise `files/list-dir/1`, but the client also handles 404/405/501 so an older Gateway or mixed deployment degrades to manual path entry and probing.

### Separate Personal Worker location from SSH runtime registration

Personal Workers are outbound, paired devices with Gateway ownership. SSH runtime registration has a different lifecycle and Java contract. The dialog may share visual primitives but must not route Personal Worker requests through `/runtime-nodes/query`.

### Registration remains authoritative

Directory listing is advisory UI. The worker revalidates the selected canonical path during `REGISTER_STORAGE`, so a directory that disappears or changes permissions between listing and creation fails safely.

## Constraints

- All user-supplied paths are untrusted.
- Allowed-root checks must be realpath-based and fail closed.
- Child entries can disappear or change while being enumerated.
- Node status can change between list, browse, probe, and create.
- Older Worker/Gateway versions may not implement `LIST_DIR`.
- The dialog must remain usable at narrow widths, with keyboard navigation, loading, empty, denied, offline, and error states.
- Personal Worker creation is an external operation and must use stable idempotency keys for ambiguous failures.

## Risks and mitigations

- **Path disclosure outside allowed roots:** reuse `evaluateDirectoryAccess`, realpath every child, and return opaque outside-root failures.
- **Credential leakage:** keep Gateway management credentials in `packages/serve`; never add them to browser boot data or client defaults.
- **Stale browse responses:** cancel requests and guard updates with node/path sequence checks.
- **Duplicate external registrations:** persist and reuse the pending idempotency key until the user abandons the operation.
- **Older deployments:** hide browsing when unsupported and keep manual probe/create behavior.
- **Large directories:** cap entries and report truncation.

## Validation plan

- Run focused CLI policy and Personal Worker request-handler tests.
- Run focused Worker Gateway route, ownership, malformed-response, offline, and cap tests.
- Run Worker Gateway client tests for route/body/header shape and unsupported fallback.
- Run `WorkspaceBindingCreator` tests for node selection, root navigation, stale responses, pending retry, and Java read-back.
- Run `managed-local-worker-management` tests for `/list-directory` field projection, bearer/loopback enforcement, route allowlisting, server-side identity injection, and secret non-disclosure.
- Build and typecheck the affected TypeScript packages. Java public API tests remain unchanged because no Java contract changes are in scope.
- Execute the E2E plan in `.qwen/e2e-tests/2026-12-26-managed-personal-worker-directory-browser.md` against a real local Gateway and Personal Worker where available.

## Acceptance criteria

1. A new Personal Worker with `files/list-dir/1` can be selected in the main Managed workspace-creation dialog.
2. The dialog can navigate from an allowed root through immediate child directories and select a canonical path.
3. A selected remote path creates a Managed external workspace and the new workspace is usable in the same dialog after Java read-back.
4. Paths outside allowed roots, symlink escapes, missing paths, non-directories, and unreadable directories do not disclose unauthorized filesystem state.
5. Older Gateway/Worker deployments keep manual path entry and probe/create behavior without a fatal UI error.
6. Browser traffic never contains the Worker Gateway management token.
7. Cross-tenant and cross-actor Gateway requests remain denied.
8. Directory results are bounded and marked when truncated.
9. Ambiguous creation retries reuse the same idempotency key.

## Open questions

- Whether future releases should add a configurable per-node directory-entry cap; the initial implementation uses 256.
- Whether a later placement UI should select a node automatically; it is intentionally excluded from this change.
