# Dynamic Workflow S13: Choosing an orchestration strategy

[English](dw2-steering.md) | [简体中文](dw2-steering.zh-CN.md)

## Problem and scope

The shared keyword and mode reminder strongly prefers Workflow for multiple steps, even though the tool says parallelism alone is insufficient. The authoring reference encourages several agents even for quick checks. Change guidance, not routing: keep explicit choices, opt-in, disablement, permissions, named-only restrictions, size and token budgets, tool contract, scheduling and UI unchanged.

## Design

In `packages/core/src`, replace the general reminder in `core/workflow-intent.ts` rather than injecting another one. When the method is open, handle a simple edit directly, use ordinary tool calls for a few independent checks and consider Workflow for multi-stage fan-out with verification and synthesis. Keep the decision in `tools/workflow/workflow.ts` behind its existing opt-in rule; a good fit alone never grants permission. In `skills/bundled/workflow-authoring/SKILL.md`, give each worker only relevant context and serialize overlapping writes. This is advice, not a lock.

## Acceptance and open question

Use collocated Vitest cases and an isolated loopback CLI capture. A typo, two lookups and a cross-package audit with the keyword receive the same guidance once, not a task classification. Without opt-in the audit gets no keyword reminder; disabling workflows suppresses it even with the keyword. Check the authoring advice stays out of the short pointer and compare text lengths, not billed tokens. Whether a real model chooses better remains unmeasured.
