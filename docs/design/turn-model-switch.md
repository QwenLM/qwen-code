# Switch models during turn recovery

[English](turn-model-switch.md) | [简体中文](turn-model-switch.zh-CN.md)

## Problem and scope

Retry retains the original input; Continue uses daemon interruption state. Neither lets the user pick another model in place. A tool failure is not evidence of a model failure. Managed pending-message delivery lacks equivalent turn recovery, so its existing controls stay unchanged. No automatic failover or default changes.

## Design

In App.tsx, offer TurnModelSwitch at the transcript tail for a current, retryable model stream or provider error. In SessionRecoveryBanner.tsx offer it for an interruption the daemon can continue. Keep both original actions. Use the visible session catalog and require explicit confirmation even when side effects are unknown. Preserve cancellation confirmation and retry identity, attachments and idempotency by delegating to the original handlers, never reconstructing a prompt.

Use setSessionModel with fourth argument `{ persistDefault: false }`. An acknowledgement is not proof: require same-owner sessionContext with the exact target selector and idle sessionStatus, and unchanged recovery eligibility. Reject stale, busy, pending, failed and duplicate attempts. Reads and admission are not a cross-client atomic transaction; server admission remains authoritative.

## Acceptance and open questions

Check desktop and narrow layouts, cancellation, switch races, wrong selectors, tool errors and one dispatch per confirmed action. Verify against an isolated daemon. No open protocol changes.
