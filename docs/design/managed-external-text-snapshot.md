# EXTERNAL session text snapshots (A1-1)

[English](managed-external-text-snapshot.md) | [简体中文](managed-external-text-snapshot.zh-CN.md)

## Boundary

Preview proves a read, not permission to submit. ManagedUserMessagePolicy normalizes ordinary attachments, ManagedAgentService gates them, and QwenHostedHarnessConnector forwards content to the SDK. None negotiates this reference. Keep public input, capabilities, OpenAPI, uploads and Hosted unchanged. Never concatenate file text into a prompt.

## Internal contract

ExternalTextReferences accepts one closed map: `path` relative to the session cwd, `scopeRevision` and `sha256` (both 64 lowercase hex digits). Tenant, actor and session come separately from trusted context. Check submission policy before and after I/O. WorkspaceFileStore and WorkspaceFilePreview require private EXTERNAL ownership, active binding and matching revision before dispatch and recheck after it. Verify the returned path, name, UTF-8 text (1–24576 bytes), length and digest. Reject drift, invalid text and offline reads without fallback.

Resolve and retry are non-transactional entry points: they must run outside a SQL transaction and refuse while one is active. Freeze the selected text and identity before any enqueue. Retry with that opaque snapshot under the same authority and current scope, without reading the path again. Fresh resolution of changed content must fail. No global cache or queue writes. Before enabling public submission, define Hosted structured consumption, atomic admission and durable command replay in JdbcManagedUserMessageStore; never persist the snapshot by default record serialization. Process restart replay is not covered here.

## Acceptance

ExternalWorkspaceGitTest uses H2 and a simulated transport to verify exact input, authorization, drift, offline and byte limits, stable retries and rejection by ordinary input. Run ModuleArchitectureTest and ClassSizeRatchetTest. No real Worker or Hosted delivery is claimed.
