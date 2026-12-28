# D23: Managed Git HTTP admission

[English](managed-git-d23-api.md) | [简体中文](managed-git-d23-api.zh-CN.md)

## Status and scope

D23 adds HTTP admission only. The parent exposes `read` (including `capabilities`) and G6 `inspect`. Neither grants write access. There are no changes to execution, grants, Worker wiring, storage or UI.

## Request and response boundaries

Keep `ManagedWorkspaceGitController.read` unchanged. Require a trusted actor and no-store responses on inspect, mutate and clone. Reject bodies over 2 MiB, duplicate keys, trailing JSON, unknown fields, mixed locators and operations on the wrong route. Echo only validated request IDs.

- Send `changes` and `patch` exclusively to `WorkspaceGitInspector` for READY LOCAL Session worktrees. Only patch adds `snapshot`; the server derives `baseCommit` and `scopeVersion`. Preserve stale snapshot conflicts, the full 2 MiB serialized response limit and no parent fallback.
- `preview` and `refs` accept a Session or Workspace plus canonical relative directory. Mutations require the same locator, request ID, target, expected head and either a preview ID (file versions for stage/unstage, identity and message for commit) or refs version (branch and remote operations).
- Clone start accepts a name and anonymous GitHub HTTPS URL. Status, cancel and retry require a job ID. All except status require a request ID. No caller-supplied credentials or actor.

Without an authorized implementation all new operations return 409 `workspace_git_unsupported` without dispatch. Future handlers must check grants and operation-specific capabilities independently. Never infer authority from discovery.

## Contract and acceptance

Keep OpenAPI, `SurfaceRegistry`, admission probes, managed surface digest, `capability-parity.ts` and generated Web Shell types together. Advance `1.181.1` to `1.182.0` on the [D27 layout](managed-openapi-layout.md). Keep the document under 1,048,576 UTF-8 bytes. Reject duplicate keys and compare the entire document against the parent plus the expected Git additions. No shared response or existing read schema changes are needed.

Validate operation, version and closed result fields before serialization. Status and cancel must identify the requested job; retry may identify a successor. Only success may expose a Workspace ID. A malformed result returns 503 without forwarding the payload.

Use valid probes to distinguish missing actor (401), hidden Session (404) and unsupported commands (409). Test malformed input (400), no dispatch, ID echo, escaped response boundaries, read discovery, route parity and deterministic type generation. Java acceptance remains pending.
