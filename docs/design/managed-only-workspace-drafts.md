# Workspace drafts in the Managed-only gateway

[English](managed-only-workspace-drafts.md) | [简体中文](managed-only-workspace-drafts.zh-CN.md)

## Scope

`--managed-only` controls the current session but does not supply the workspace action used by the unified sidebar. Connect that action for both LOCAL and Personal Worker EXTERNAL workspaces without changing the embedded shell API, daemon, unified application, workspace menus or session creation protocol.

## Navigation and ownership

- The gateway controls a session or a draft. `managedSession` wins on deep links. A draft may carry `managedDraftWorkspace`, an opaque workspace ID, never a path, prompt or authorization. Keep unrelated query parameters and fragments. Choosing the first target on an untargeted draft refines the same history entry; transitions between distinct targets push entries. Back, Forward and reload read the same selection without pushing.
- When leaving a non-default working directory requires confirmation, the creator exposes the current workspace ID to the gateway, not the directory. The sidebar requests the destination in memory only. History keeps the current workspace (pinning an implicit selection with `replaceState`); only **Switch** commits the new ID. **Keep selection** resets the request even when the URL is unchanged. Reload restores the original workspace with its default directory and unsent text. Back and Forward apply the same guard: an earlier draft entry targeting a different workspace is a request, not consent to move the current text. Session links still open directly.
- Keep the title as a fold control. The adjacent action leaves secondary views, closes the compact drawer and requests the workspace through the existing creator. Do not remount the creator on draft switches: it owns unsent input, workspace validation, directory confirmation and pending receipts. An earlier creation can refresh the list but must not replace a newer draft for another workspace.

## Acceptance

Compare both modes in Chromium with an empty LOCAL and EXTERNAL workspace. Check folding, disabled rows, deep links, history, delayed replies and pending recovery. Navigation alone must never create or retry a session. After editing LOCAL to `L/src` and requesting a Worker, check the URL and the actual request after Enter: reload before confirmation stays on LOCAL `L`, Keep retains LOCAL `L/src`, and Switch uses the Worker’s default `.`. A failed lookup or lost permission must not redirect input to the default workspace.
