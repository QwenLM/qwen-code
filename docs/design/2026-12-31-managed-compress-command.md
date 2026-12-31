# `/compress` in existing Managed sessions

[English](2026-12-31-managed-compress-command.md) | [简体中文](2026-12-31-managed-compress-command.zh-CN.md)

## Problem and scope

The context button uses a [Managed operation](2026-10-22-managed-context-compression.md), but typing `/compress` can submit a model turn. Fix the existing-session composer only. Neither `LOCAL` nor `EXTERNAL` placement grants compression. Session creation, other commands, Daemon and server policy stay unchanged.

## Routing and draft ownership

- Offer the built-in in the slash menu only with the provider API and the current session's `contextCompression` capability. Respect a matching pinned Skill; do not guess while its catalog is unknown. Keep normal completion and explicit submission separate.
- Match a leading command token in the original draft, before references can disguise it. Keep retries of existing messages on their original path. Reject busy or unavailable compression, attachments, references, and custom instructions locally. The Managed request has no instructions field. Never silently discard input or fall back to submitting or queueing a turn.
- Use the button's controls, revision, idempotency key and recovery flow. Only a confirmed `compressed` or `noop` result may commit the unchanged command draft in its original session. Button presses never consume a draft.

## Acceptance

Type `/compress` in Chromium with both workspace fixtures. Expect one compression request and no turn or queue submission. Check the menu, rejection messages and retained drafts on desktop and touch layouts. Cover duplicate submissions, recovery, session changes, Skill collisions and prompt retries with focused tests. This verifies client routing, not server authorization.
