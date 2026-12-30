# Editing saved workflows as project copies

[English](dw3-edit.md) | [简体中文](dw3-edit.zh-CN.md)

## Problem and boundary

`WorkflowRunsPage` shows a script snapshot. Core `saveWorkflowScript` offers exclusive creation but its overwrite mode has no conditional revision. Neither the schema version nor a run's `sourceRef` identifies a current file. S9 therefore only creates copies. No version store, template list, run history actions, comparison between runs, or script execution.

## Design

- In saved details, mount `WorkflowScriptEditor` with `initialScript`, `sessionId` and optional `original` detail. Templates omit `original`; key by session and draft identity to reset state. The editor owns a transient draft and shows the changed range between common lines at the start and end. Closing discards it. Re-read the original by name on save and compare source, path and text. On change or failed verification require explicit acknowledgement. This is a snapshot check, not a lock.
- Web Shell `saveWorkflowCopy` verifies session and `workflowToolFeatures.saveCopy`, then sends `save-copy` with the new name as `taskId` and `script` through the SDK workflow action. Refresh commands on success. Missing support disables submission. An uncertain result must not cause an automatic retry.
- Extend the existing ACP protocol, bridge, owner-scoped REST and ACP dispatch allowlists and CLI `acpAgent`. Require trusted workflow controls and a trusted folder. Ignore client paths and overwrite flags. Only create `.qwen/workflows/<name>.js` in the session project via Core (`wx`); refuse visible name collisions. Extensions are input only. Preserve source including metadata; the filename is the new command name.

## Acceptance and follow-up

Check session switches, legacy hosts, changed sources, invalid names, concurrent creation, symlinks and trust denial in targeted tests; inspect desktop and narrow Chromium offline. No open decision for this slice. In-place editing would need a conditional write contract.
