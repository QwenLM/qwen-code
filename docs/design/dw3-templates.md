# S10: Read-only workflow examples

[English](dw3-templates.md) | [简体中文](dw3-templates.zh-CN.md)

## Problem and scope

At `6b5ac7e99768b`, New opens chat. Users cannot inspect a runnable example first. Add Templates alongside New in `WorkflowRunsPage`, without changing chat, saved details, history or protocols. S9 owns saving. Only offer Edit a copy when the active session matches the commands snapshot and advertises `saveCopy` (including workspace trust). Otherwise keep preview and copy available.

## Design and constraints

`WorkflowTemplates` uses the shared dialog, local selection and explicit clipboard action. Preview the exact plain text from `workflow-templates.ts`. No evaluation, model request or persistence on selection. Report copy failure and leave the text selectable.

Each script declares a required string `target` via `meta.inputs` and rejects blank or oversized input (over 200 characters). Map one code area in one call, or review it then verify the findings against source in two sequential calls. Allow only `glob`, `grep_search` and `read_file`. These examples target local execution: hosted text-only agents reject `tools`. Verification is static, not a test run. Reject missing or blank responses; bound the review passed to verification. These are dispatch limits, not cost guarantees or proof of correctness.

## Acceptance and follow-up

Use real metadata parsing, form conversion, preflight and offline orchestrator dispatch tests for valid inputs, failures and tool restrictions. Check desktop and narrow Chromium, both themes, exact copy, failure and keyboard focus. A new draft starts in `WorkflowScriptEditor` with the selected source and an empty name. Keep drafts per template and session outside the dialog host, so switching templates, closing the dialog or leaving and remounting the Workflows view restores typed text; clear them on save, discard, session change or loss of capability. While a copy save is in flight, template switches, discard and dialog close stay blocked so the outcome cannot render into an unmounted editor. Only explicit save creates a new project file; reject collisions and refresh commands through the existing save action on success. Never run a template from this dialog. Keep existing size gates.
