# D7: Managed Git read discovery

[English](managed-git-d7-capability.md) | [简体中文](managed-git-d7-capability.zh-CN.md)

## Registration

At `d36639edc32` embedded opt-in exposes reads and credentials together. Neither boot nor Workspace binding authorizes Git. Both standalone modes register discovery instead: mixed creates the Java provider directly, Managed-only forwards through `ManagedAgentWebShell`. Preserve explicit embedded opt-in.

## Selection and handoff

Only the active creation selection (including its directory) or current Session detail drives `POST /api/agent/web-shell/v1/workspaces/git/read` with `operation: capabilities` and either `{workspaceId, cwdRelative}` or `{sessionId}`. `cwdRelative` is normalized with the same relative-path rules as the server before sending and comparing. No row scans, status probes or Session fallback. D13 checks actor, binding and worker. Require matching operation, data `v: 1`, `gitRead: true`, boolean `gitInspect`, exact Workspace and normalized directory, and exact presence and values of Session and READY worktree identity and revision. D10 can use the returned `gitInspect` only for that worktree; read alone never implies inspect.

## Lifetime and acceptance

Bind results to the exact `gitDiscovery` instance and selection key; a provider change drops access immediately even with the same `storageKey`. Abort superseded probes and revalidate on window focus. Revalidation compares the grant key by value: an unchanged grant keeps open dialogs, buttons and in-flight reads alive, and transient recheck failures (5xx, 429 or network errors) also retain it. Denials (other 4xx), 200 responses with `gitRead` false or mismatched identity, and 4xx read failures drop access and close the dialog; read denial also aborts any in-flight capability recheck so a late reply cannot resurrect it. Session summary polling only drops the summary on terminal or auth-failure signals. Inspect 401/403/404 downgrades only `gitInspect` to false and returns to the read panel; inspect 5xx, 429 and cancellations keep the grant. An initial transient probe failure without a current grant retries at most twice after 2s and 5s (timers cleared on target change or unmount); once a grant exists, transient focus-recheck failures do not retry and simply keep the existing grant. The server reauthorizes every operation. List failures in the selector or sidebar do not clear an existing grant or selection on their own; selection publishing pauses during loading or debounce and clears when no active target remains in the known items or on unmount. Missing or malformed replies, old workers and initial denials leave no entry. Test both registrations, target changes, late replies, provider changes, path normalization, unchanged or transient focus rechecks and denials. No write access or migration.
