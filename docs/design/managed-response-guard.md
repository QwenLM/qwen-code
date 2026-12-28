# Managed action retries within one page

[English](managed-response-guard.md) | [简体中文](managed-response-guard.zh-CN.md)

## Problem and scope

A hook-local lock disappears on remount or timeout. HTTP 202 means admission, not delivery. Protect session responses and future Inbox callers within one page, not across tabs, refresh or page closure. No Inbox write UI, persistent state, server or Legacy changes.

## Decision

Share a synchronous reservation between both Managed controller bindings and `useManagedActions`. Bind the provider identity and client to the source session and Action. Pin kind, both revisions and the existing canonical response key; do not retain question text or credentials. Reject conflicting or expired attempts. Keep uncertain reservations across navigation and identity changes. A different identity cannot resume the original request.

Only explicit identical retries may replay a lost admission. With an operation ID, the Java provider follows that operation instead of submitting again. Keep the controller's pending operation until authoritative settlement. Never infer delivery from an absent list row. Ambiguous failures can prevent further decisions until expiry; this is preferable to guessing.

The Java provider binds reservations to the server and `productScope`. Without an explicit actor scope, a replacement provider cannot prove continuity and cannot resume a reserved Action. Ignore stale rows after authoritative completion or cancellation. After a confirmed operation failure, only `action_response_delivery_failed` restores the card for an explicit retry of the same decision. Other confirmed failures keep it hidden across views and later reads. A failed query alone leaves the operation available for another query.

Local wall-clock or elapsed-time expiry alone does not release an unconfirmed reservation; it remains for the page until authoritative settlement or expiry. An `action_response_decision_expired` result or list row (including the read-only Inbox and Fleet) ends that revision even when the local clock disagrees. A later stale list cannot revive it. A fresh delivery failure may restore the card, not replace the decision. Reads started before or during a newer submission cannot use an older failure to reopen it, even across mounts. A known unconfirmed operation is queried first.

An open session removes an ended card as soon as another view observes its terminal state, even without polling. When a different view confirms an operation, each still-mounted controller that observed admission receives its settlement once. A delivery failure therefore releases the original controller’s pending operation for an explicit identical retry. A blocked change of decision shows the existing retry notice.

## Acceptance

Exercise overlapping mounts, switching back, timeouts before and after admission, canonical question ordering, refusal, expiry and terminal results with mock transports. Run focused Web Shell tests, build, typecheck, bundle and managed-host build. Compare isolated Chromium at 1280 and 390 pixels against D3b: no second write on conflict or known operation. No live approvals.

Verify the composer returns when Inbox observes expiry, the original view can retry after another view confirms delivery failure, and unmounted controllers receive no further settlement.
