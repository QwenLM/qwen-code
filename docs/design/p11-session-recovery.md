# P11: Managed session failure guidance

[English](p11-session-recovery.md) | [简体中文](p11-session-recovery.zh-CN.md)

## Problem and scope

`use-managed-recovery.ts` already scopes verdicts and polls. External reattachment requires server permission and explicit confirmation. Explain failures in the existing conversation and confirmation dialog with shared translations. Reuse the existing recovery refresh path without adding endpoints, permissions or automatic retries.

## Decisions

Use six local translations in `managed-recovery-messages.ts`. Match exact structured codes from the session summary, current failed turn, submission or recovery verdict. For `personal_worker_offline`, check the Worker connection. For `workspace_busy`, wait and refresh. For `runtime_binding_changed`, refresh and reconnect when available. Preserve known model guidance. Never infer a cause from HTTP status, capability or free text. A failed status read alone gives no evidence of a Worker failure.

Preserve loop-protection and Goal-quota guidance, and offer no replay for either. Block replay for `awaiting_evidence`, `runtime_broker_execution_unknown` and `ssh_runtime_outcome_unknown`. Keep the warning to check effects when a subsequent read fails. A localized summary must preserve loop protection and unknown outcomes from the same turn. A newer turn gets its own retry decision. If the summary masks the failure and the turn's terminal event is missing, withhold replay instead of treating the turn as safe to repeat. If reattachment returns an unknown outcome, withdraw the old confirmation action and refresh recovery. Only a fresh verdict can offer confirmation again. Closing and reopening an unconfirmed confirmation for the same session and reason keeps its warning and reuses its idempotency key instead of starting a new intent. A pending request's retry decision depends on its own record; an earlier unknown turn must not withdraw same-key retry for a later unconfirmed submission.

Keep specific billing, permission, active turn and missing session guidance. Distinguish unconfirmed admission (existing manual retry with the same key) from an explicitly unknown execution (no Retry or Ctrl+Y). Before dispatch, save the pending draft with an optional `outcomeUnknown` flag, without storing diagnostics. An ordinary unconfirmed response restores the retryable record. Explicitly unknown execution, an interrupted dispatch, an abort while the guard is being saved, or a failed storage update leaves replay disabled across reloads. Older records have no flag. Discard restores editing; this does not undo work. Test both paths, including switching conversations.

## Risks and acceptance

A gateway code may be hidden by the provider. In that case show neutral guidance, not a guessed cause or raw diagnostics. Exercise the Managed browser fixture with intercepted HTTP, including narrow layout, failed read then recovery, switching sessions and no extra writes. Verify the smoke filter and focused tests. No backend or device changes. Open question: which deployments propagate specific Worker codes unchanged?
