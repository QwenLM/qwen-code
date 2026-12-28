# D7: Managed Git read discovery

[English](managed-git-d7-capability.md) | [简体中文](managed-git-d7-capability.zh-CN.md)

## Registration

At `d36639edc32` embedded opt-in exposes reads and credentials together. Neither boot nor Workspace binding authorizes Git. Both standalone modes register discovery instead: mixed creates the Java provider directly, Managed-only forwards through `ManagedAgentWebShell`. Preserve explicit embedded opt-in.

## Selection and handoff

Only the active creation selection (including its directory) or current Session detail drives `POST /api/agent/web-shell/v1/workspaces/git/read` with `operation: capabilities` and either `{workspaceId, cwdRelative}` or `{sessionId}`. No row scans, status probes or Session fallback. D13 (`8e258e677a8`) checks actor, binding and worker. Require matching operation, data `v: 1`, `gitRead: true`, boolean `gitInspect`, exact Workspace and directory, and exact presence and values of Session and READY worktree identity and revision. D10 can use the returned `gitInspect` only for that worktree; read alone never implies inspect.

## Lifetime and acceptance

Bind results to provider and selection; replace the provider on actor changes. Abort superseded probes and revalidate on window focus. Revalidation compares the grant key by value: an unchanged grant keeps open dialogs, buttons and in-flight reads alive. Only denial, a failed read or a target change drops access and closes the dialog. Selection publishing does not clear the current target during debounce or list refresh, only when no eligible target remains or on unmount. The server reauthorizes every operation; discovery cannot detect silent revocation instantly. Missing or malformed replies, old workers and denials leave no scoped entry. Test both registrations, target changes, late replies, unchanged focus revalidation, credential isolation and Session failure. D8 owns generated contracts and D10 owns SessionChanges in the base branch. No write access or migration.
