# Managed Inbox inline response

[English](managed-inbox-inline-response.md) | [简体中文](managed-inbox-inline-response.zh-CN.md)

## Problem and scope

`ManagedPendingInbox` currently opens the exact session action. Keep that path. Offer details only for top-level complete `write_file` and structured `ask_user_question` when Java explicitly returns `inboxResponseEligible: true`. Eligibility is not authorization. No Legacy, generated contract, server, bulk action or persistent polling changes.

## Decisions

The Java provider projects the flag explicitly. Fleet holds a locator, not a submission payload. Re-read the single session on inspection and before sending. Require one matching session/action, provider and client, call, kind, both revisions, expiry and unchanged reviewed input. Never select a replacement. Drop stale reads on close or identity change.

Use `ToolApproval`, `AskUserQuestion`, canonical answers and the page-local `managed-response-guard` shared with chat. Expose reservation state without storing answer text. An unknown result permits explicit identical retry only; a known operation permits only status lookup. When an unknown-result detail remounts without its retained answer, guidance points to the session instead of offering an unusable retry. A scoped `action_forbidden` refusal disables responses; a bare transport 401/403 remains retryable so refreshed credentials can retry. A lookup 403 after admission leaves only explicit status checks available. Admission is not completion: verify the decided target before refreshing. Free-text drafts stay in page memory only while the action is answerable, surviving detail reopen and transient read failures; expiry, terminal states and identity changes drop them. Drafts are never persisted or recovered across reloads.

Local clock changes never free a reservation. Preserve chat observers until authoritative settlement or expiry. An admitted operation can outlive its eligibility: an already open detail may still check it without writing, but a new ineligible row only opens the session. Terminal refusal closes the action; a confirmed delivery failure leaves identical replay to chat.

## Acceptance

Test projection, fallback, exact navigation, mismatches, expiry, races, remount, rejection and uncertain delivery. Compare isolated Chromium at 1280 and 390 pixels with synthetic transport only. Run focused tests, build, typecheck, bundle and managed-host isolation. No open policy questions.
