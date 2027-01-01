# One saved workflow run: resources and model

[English](dw2-budget.md) | [简体中文](dw2-budget.zh-CN.md)

## Gap and scope

Preview warnings predict neither fan-out nor cost. Let a user constrain one confirmed start without changing the script, session, prompts, history or retry. No prices, billing guarantee or automatic model ranking.

## Contract and execution

- Web Shell `WorkflowRunBudget` keeps optional positive safe integers `maxAgents`, `concurrency`, `maxOutputTokens` and `defaultModel` separate from JSON args. Only offer the form with `runSavedBudget`; recheck session support at submit. Blank uses the original call. SDK encodes a budgeted `run-saved` as `run-saved-with-budget` so old REST, ACP or child validators reject rather than drop limits. The bridge forwards to the live owner; the CLI validates and reuses the same saved launch and mutation lock.
- Saved detail offers unique current-auth chat selectors, not endpoints or credentials. Only offer a selector when lookup without an endpoint resolves to the same registry entry. Recheck membership on launch. Apply the qualified default only at live dispatch to calls without model or agent type, including nested calls. Like session defaults, this preference is not part of script identity: retry must not repeat successful steps when the one-shot choice expires. This is a cost preference, not a price promise. Availability is a configuration snapshot, not a credential probe.
- Pass host-only options through WorkflowTool to WorkflowRunner. Intersect agent admissions and scheduler slots with host limits. WorkflowBudgetImpl counts reported output independently from any turn target; check the smaller remaining allowance at admission and slot acquisition. Already running agents can overshoot; no cancellation or input accounting. Without saved-start options, the one behavior change is that an operator env cap also bounds a run that has a turn target (it was previously ignored under a directive).

## Acceptance

Verify invalid and stale requests fail closed, exact args survive, concurrent runs stay isolated, stricter host limits win and dispatch respects explicit models. Exercise the bundled daemon with Chromium and an offline model. No open questions.
