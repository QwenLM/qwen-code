# Dynamic Workflow S5a: recovery preview

[English](dw2-replay-preview.md) | [简体中文](dw2-replay-preview.zh-CN.md)

## Problem and scope

History and task details send controls immediately. “Retry failed path” suggests only failed work runs again. Explain the selected operation before dispatch without changing the runner, journal, run-saved, budget, prompts or post-run reporting (S5b).

## Contract and design

- `workflow-run-registry.ts` needs a paused live handle for `resume`: continue scheduling without initiating a new replay. A historical snapshot cannot resume online.
- `acpAgent.ts` starts `retry` with the original run ID and `rerun` with a new one. Both use original arguments and prefer the current readable script path over stored source. Both confirmations warn that one-time limits and the default model selection expire. Rerun skips reuse.
- `workflow-journal.ts` and `workflow-orchestrator.ts` chain arguments, previous key, prompt and normalized call options. Only the uninterrupted prefix of matching valid agent results is reusable. A missing or invalid result or changed call ends reuse even for later successes. Writes and external requests can repeat.
- `TasksStatusMessage.tsx` keeps capability and argument gates. A shared `WorkflowRecoveryAction` alert dialog identifies the run and explains the selected mode. Use only public identity and lifecycle metadata; no script evaluation, journal lookup, prompt/result inspection or new request. Journal availability and future hits are unknown, not historical completion counts. Server refusal remains authoritative. Use the `transcript` build mode to exclude interactive code from export. Pass the snapshot session ID to the local `controlWorkflowTask` action so `actions.ts` can reject a changed session before sending, even if React has not rendered the switch.

## Acceptance and open questions

Test both task details and the runs page. Cancel or change session without dispatch; confirm once even on rapid clicks. Preserve refresh, refusal, legacy and read-only behavior. Inspect desktop and mobile in Chromium. No open protocol decisions: exact prediction would require runtime information and is out of scope.
