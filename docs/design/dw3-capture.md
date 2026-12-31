# S14: Save a completed temporary workflow

[English](dw3-capture.md) | [简体中文](dw3-capture.zh-CN.md)

## Problem and source

The CLI has `/workflows`, not `/workflow save`. Its background detail uses `s` and `entry.script`. Web task status has no script. `readSavedWorkflow` resolves today's definition, not the executed version. Neither logs, tool input, results, `sourceRef` nor `scriptPath` prove which bytes ran.

## Design and boundaries

- `tasksSnapshot.ts` and `workflow-history.ts` signal source availability without exposing code. Only successful unnamed runs with source in the owning session qualify. Filter each response by session without modifying shared project history. Match caller UUIDs case-insensitively and other IDs exactly.
- Extend `workflow-action` in ACP protocol, bridge, Serve REST and ACP HTTP/WS, SDK and CLI. `preview-run` returns only source and digest; `save-run` requires `capture: { name, digest }`. Both require a session-bound client and use the live session owner, trust, reset and transfer guards and the run mutation lock. SSH and execution sandboxes do not advertise capture. The CLI checks ownership and state again, checking its registry, then the validated same-ID snapshot, then only the owning session's still-unpersisted history. A visible user or ancestor workflow also reserves its name. No path reads, script uploads, execution or approval changes.
- `TasksStatusMessage` mounts `WorkflowCapture` only in interactive detail. Show the full source, destination and warning about embedded secrets. Require a new name and explicit confirmation. Recheck the digest and call core `saveWorkflowScript` in project scope without overwrite. Refresh commands on success. Do not copy arguments, credentials, logs or results. Literal secrets already in source cannot be reliably detected; cancel if present.
- No S9 generic writer, S11 list or recovery changes. Older peers without the source signal have no entry. Missing ownership, missing source, stale preview and conflicts fail closed.

## Acceptance and open questions

Verify registry and snapshot identity, changed source, denied and duplicate writes, exact saved bytes, cancellation and session switches. Check narrow/dark and desktop/light Chromium. No open dependency on S9; editing or redacting source is outside this slice.
