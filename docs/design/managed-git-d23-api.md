# D23: Managed Git HTTP admission

[English](managed-git-d23-api.md) | [简体中文](managed-git-d23-api.zh-CN.md)

## Status and scope

D23 adds HTTP admission only. The parent exposes `read` (including `capabilities`) and G6 `inspect`. Neither grants write access. There are no changes to execution, grants, Worker wiring, storage or UI.

## Request and response boundaries

Keep `ManagedWorkspaceGitController.read` unchanged. Require a trusted actor and no-store responses on inspect, mutate and clone. Decode bodies with strict UTF-8 (`CodingErrorAction.REPORT`), rejecting UTF-16/UTF-32 encodings and malformed bytes as 400 and ignoring at most one leading UTF-8 BOM. Do not set `consumes` on the mappings: documented requests use `application/json`, while omitting `consumes` preserves G6 vendor-JSON clients and avoids a 415 refusal before the actor check. Reject bodies over 2 MiB, duplicate keys, trailing JSON, unknown fields, mixed locators and operations on the wrong route. Echo only validated request IDs.

- Send `changes` and `patch` exclusively to `WorkspaceGitInspector` for READY LOCAL Session worktrees. Only patch adds `snapshot`; the server derives `baseCommit` and `scopeVersion`. Preserve stale snapshot conflicts, the full 2 MiB serialized response limit and no parent fallback.
- `preview` and `refs` accept a Session or Workspace plus canonical relative directory (length limit 1,024 Unicode code points, delegated to `WorkspaceFileStore.Locator`). Mutations require the same locator, request ID, target, expected head and either a preview ID (file versions for stage/unstage, identity and message for commit) or refs version (branch and remote operations). Identity names and file paths follow the index engine's rules, including U+FFFD rejection and edge-character checks. String `maxLength` bounds (`cwdRelative`, names, message, file paths) count Unicode code points consistently with JSON Schema.
- Clone start accepts a single-segment directory name (never `.`, `..`, `.git`, `/` or `\`, with trimmed edges and no leading/trailing dot) and an anonymous GitHub HTTPS URL. Status, cancel and retry require a job ID. All except status require a request ID. No caller-supplied credentials or actor. Results bind status and cancel to the requested job ID and cap `ahead`/`behind` at the JS safe integer maximum. `refs` remote names accept dotted names up to 254 characters (excluding `..`) as the refs engine emits, while remote writes keep strict names.

Without an authorized implementation all new operations return 409 `workspace_git_unsupported` without dispatch. Future handlers must check grants and operation-specific capabilities independently. Never infer authority from discovery. Handlers project worker request fields (workers reject HTTP-only keys such as `sessionId` and `requestId`) and supply `target`, the HTTP binding digest added to `preview`/`refs` result data (the raw workers do not emit `target`).

## Contract and acceptance

Mark `mutate` and `clone` as `partial` (remaining implementation work) rather than `implemented`; the Web Shell generator excludes only `planned`, so marking them `partial` instead of `implemented` does not remove their routes from generated client types. `inspect` stays `implemented` for `changes`/`patch` and its description states explicitly that `preview`/`refs` return 409 `workspace_git_unsupported` without deployed command support. Keep OpenAPI, `SurfaceRegistry`, admission probes, managed surface digest, `capability-parity.ts` and generated Web Shell types together. Advance `1.183.1` to `1.183.2` on the [D27 layout](managed-openapi-layout.md). Keep the document under 1,048,576 UTF-8 bytes. Reject duplicate keys and compare the entire document against the parent plus the expected Git additions. No shared response or existing read schema changes are needed. Some Java request rules (canonical paths, full branch ref grammar) remain stricter than the schema patterns and fail closed with 400.

Validate operation, version and closed result fields before serialization. Status and cancel must identify the requested job; retry may identify a successor. Only success may expose a Workspace ID. A malformed result returns 503 without forwarding the payload.

Use valid probes to distinguish missing actor (401), hidden Session (404) and unsupported commands (409). Test malformed input (400), no dispatch, ID echo, escaped response boundaries, read discovery, route parity and deterministic type generation. Verify Java suites, Checkstyle and SpotBugs locally on stacked bases, and verify real Tomcat HTTP over loopback with signed authentication, H2 and a real Git worktree.
