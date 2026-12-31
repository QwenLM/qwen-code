# Personal Worker workspace actions

[English](worker-workspace-menu.md) | [简体中文](worker-workspace-menu.zh-CN.md)

## Problem and decisions

An empty remote workspace has no management menu. Session Git discovery cannot read external storage. In `ManagedWorkspaceNavigation`, keep new task and add an accessible menu with the bound path, copy, rename and confirmed removal. Show branch and changed files without a session; open a read-only diff. Report unavailable states instead of showing a clean tree.

## Boundaries

Use `worker-gateway-client`, the authenticated managed-local proxy, Gateway and the owning Worker. Resolve tenant, actor and binding server-side. Only bounded status and diff reads at the bound root are allowed, never local fallback. Keep Java workspace visibility and ownership authoritative. Persist names across clients. Reject unsafe removal, preserve history and never delete remote files. No Git writes or deployment.

## Compatibility and recovery

Deploy Gateway, Java and the proxy before the UI. The proxy checks `X-Qwen-Workspace-Management` on every workspace action (returning `501` to legacy Gateways before calling Java) and forwards the binding revision on mutations. Worker Git reads apply a local 10 s budget rather than comparing cross-host `expiresAt` timestamps against local clocks; the Gateway relay timer governs cross-host expiry. These stores do not share a transaction. If Java retired the workspace before Gateway synchronization was interrupted, explicitly adding the same directory completes that removal and retries once. Listing is read-only. Retry a failed rename with the desired name. Removal retires the old ID. Adding the same directory again retains the physical key, increments the registration revision and derives a new workspace ID. Old references cannot change the new binding or attach its history. First registrations retain the original ID format. Do not remove a legacy binding to enable Git: upgrade the Worker and select the same directory again via Add workspace to record its identity. Visible rows share two status slots, and Personal Worker workspaces skip managed Git capability probes. `workspace/git/1` returns at most 256 KiB per response and only supports a checkout rooted at the binding with its own `.git` directory. Status counts untracked files by streaming NUL separators (`ls-files --others`) under a separate 32 MiB stream cap so huge untracked trees still report an accurate count. Read-only diffs preview up to 128 untracked files within the response budget and append an omitted-count note for those not previewed (including entries beyond the 128-file preview cap, directory entries such as nested repositories, names git cannot represent safely, and non-UTF-8 text content, which are never opened). Symlinks, hard links, unsafe paths, and oversized single files or cumulative patches exceeding the 256 KiB response budget still refuse the diff with 409 rather than being silently omitted. Inspection verifies critical `.git` metadata directly without walking loose objects, neutralizes `core.hooksPath`, and supports partial clones strictly offline (`GIT_NO_LAZY_FETCH=1`, empty `GIT_ALLOW_PROTOCOL`), while rejecting execution or path-escape config keys, symlinks and alternates.

## Acceptance

Test empty rows, keyboard, narrow screens, copy, cancellation, refresh, errors and offline nodes; verify repository changes against temporary Git fixtures, reject foreign access and busy removal. Check compatibility with older services and unchanged local actions.
