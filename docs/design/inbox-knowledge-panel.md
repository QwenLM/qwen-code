# PR model preferences in Inbox Learning (#22553)

[English](inbox-knowledge-panel.md) | [简体中文](inbox-knowledge-panel.zh-CN.md)

## Scope

Experience entries are guidance, not model preferences. Add a separate `InboxKnowledgePanel` to `InboxLearningPanel`, with six-language learning messages. Reuse the project filter: only a single project in both `view.workspaceIds` and `view.settings.workspaceIds` with learning enabled can open it. The daemon checks live visibility. Do not change experience CRUD, models, grants, SDK or Serve.

## Decisions

List with `listInboxKnowledge` and show only `pr_attention`. Send `user_preference`, an optional actionable PR signal (`failingCi`, `conflict`, `changesRequested` or `unresolvedThreads`) and up to 4096 characters to `previewInboxKnowledge`. Show structured results, never tokens or raw errors. Only explicit, nonconflicting drafts with a token allow separate confirmation. `saveInboxKnowledge` resends the same input and token; the UI never persists the text. Confirm `revokeInboxKnowledge` separately with the listed item and revision. Current planning consumes only maintenance preferences with actionable PR signals; development preferences remain in the knowledge base for future routing.

Discard pending confirmations on edits. Reset on project or settings revision change, loss of access or learning shutdown. Ignore late results. Reload after writes; errors invalidate stale data without falling back to management. Keep the typed draft through failures and reload, including a top-level refresh that reloads the list without remounting the input, clearing it only after a successful save. Revocation controls include the preference in their accessible name and move focus to confirmation. If a daemon does not return a confirmation token or the knowledge route returns 404, show the unsupported-daemon message instead of suggesting a retry loop. The daemon remains authoritative for concurrent changes.

## Acceptance

Use synthetic SDK and component tests for error recovery, keyboard focus and stale responses. Use desktop/mobile Chromium to verify preview without writes, confirmation, reload, revocation, old daemon isolation and no horizontal overflow. No open protocol decisions.
