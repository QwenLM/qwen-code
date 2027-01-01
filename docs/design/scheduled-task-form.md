# Scheduled task form (S4)

[English](scheduled-task-form.md) | [简体中文](scheduled-task-form.zh-CN.md)

## Problem and scope

The schedule follows optional routing and Gate fields. Users must scroll past them to set the time and cannot review the effective configuration before saving. Change only the create/edit form in `ScheduledTasksDialog.tsx`, its CSS module, translations and tests. Leave the list, cron parsing, daemon and request formats unchanged.

## Decisions

- Keep templates, workspace selection and Prompt references together. Invalidate pending reference lookups on workspace change. Resolve secondary-workspace extension, skill and MCP references through the form's workspace client (skills via the cached workspace route, extensions filtered by `effectiveActivation === 'enabled'`); the primary workspace uses the global actions, and MCP resolves by directory when available. Editing stays pinned. Move the schedule immediately after Prompt and its toolbar.
- Explain independent runs (default), a dedicated conversation and binding the current conversation where supported. Keep delivery visible beside this decision; never switch modes automatically to enable delivery.
- Keep model/group and eligible Gate fields mounted in a disclosure. Open saved settings on edit and reveal invalid fields on submit. Reapplying a template changes only name, prompt and schedule among the inputs.
- Derive a final summary from the draft: workspace, schedule, session, effective model policy and delivery destinations. Never present inactive model overrides as effective.
- For one-shot edits, both the preview and summary state that the task runs once at the next cron match. Saving preserves the original recurrence.

## Acceptance and open questions

Check field order, focus after errors, template and edit round trips, workspace isolation and unchanged payloads in focused tests. Inspect desktop and phone browsers with isolated data for wrapping, keyboard access and reachable actions. No open decisions.
