# Inbox: confirmed model preferences (H2)

[English](inbox-knowledge-save.md) | [简体中文](inbox-knowledge-save.zh-CN.md)

## Boundary

H1 previews but cannot remember a choice. H2 adds local data only: no episodes, evidence, grants, model selection, planning, UI or SDK changes.

## Protocol

Under `/daemon/inbox/agent/manage/knowledge`, all POSTs use no-store, strict origin and primary credentials. Management and storage recheck learning and workspace access. `preview` returns a `token` only for an entirely explicit, nonempty batch. A process-local HMAC binds normalized input, drafts, settings revision and snapshot revision. `save` accepts only `{preview, token, confirmed:true}` where `preview` is the original input. Reparse before verifying; restart or revision changes require fresh preview. `list` accepts `{workspaceId}` and returns `{revision, items}`. `revoke` accepts `{item, revision, confirmed:true}` and removes only the exact current row.

## Persistence and validation

Daemon learning wires a single synchronous writer per audit path. The independent `.knowledge.json` suffix stores version 1, a random revision after each change and up to 1000 structured rows (512 KiB), never text or tokens. Atomic private replacement; no cross-process locking. The global revision conservatively invalidates pending edits across workspaces. Key: workspace, event, optional PR signal and routine. Repeat choices are no-ops; conflicting batches fail together. Revoke before replacing.

Isolated HTTP and store tests must demonstrate restart persistence, stale and forged request rejection, live denial, scoped deletion and fail-closed corrupt or oversized storage. No open decisions for H2.
