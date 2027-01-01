# Switch models during turn recovery

[English](turn-model-switch.md) | [简体中文](turn-model-switch.zh-CN.md)

## Problem and scope

Retry retains the original input; Continue uses daemon interruption state. Neither lets the user pick another model in place. A tool failure is not evidence of a model failure. Managed pending-message delivery lacks equivalent turn recovery, so its existing controls stay unchanged. No automatic failover or default changes.

## Design

In App.tsx, compose TurnModelSwitch around the status-tail result at the transcript tail for a current, retryable model stream or provider error, including legacy `terminated (cause: …)` socket drops while excluding local tool failures. In SessionRecoveryBanner.tsx attach it to the Continue button as a split-button dropdown trigger when alternate models exist for an interruption the daemon can continue, including writable split-view and side-task panes that share the banner; model-switch errors report inside the banner message region so the action group stays aligned. Keep both original actions. Use the visible session catalog and require explicit confirmation even when side effects are unknown; name the selected model clearly in the confirmation. Preserve cancellation confirmation and retry identity, attachments and idempotency by delegating to the original handlers, never reconstructing a prompt. When cancellation needs confirmation, confirm it before switching the model so declining it never leaves a switched model without the continuation. One shared lock covers original retry, original continue and model-switch attempts across transient option-list changes.

Use setSessionModel with fourth argument `{ persistDefault: false }`. An acknowledgement is not proof: require same-owner sessionContext with the exact target selector and an idle sessionStatus, and unchanged recovery eligibility. Treat an unsupported active-work capability as idle when daemon-owned work flags are clear, but reject active and unknown states. Reject stale, busy, pending, failed and duplicate attempts. After a verified switch, trigger the existing read-only model context refresh so the displayed context window and session context stay current without writing settings. Reads and admission are not a cross-client atomic transaction; server admission remains authoritative.

## Acceptance and open questions

Check desktop and narrow layouts, cancellation, switch races, wrong selectors, tool errors and one dispatch per confirmed action. Verify against an isolated daemon. No open protocol changes.
