# Web Shell side tasks, wave 3: context, directories and results

[English](web-shell-side-task-wave3.md) | [简体中文](web-shell-side-task-wave3.zh-CN.md)

**S12a local implementation update · 2026-12-31 · integration baseline `c01cdc849ff64`**. The S8/S9/S12b contracts below remain proposals; S12a is implemented and runtime-verified as recorded in staged acceptance.

## Problem and scope

A user comparing two fixes may want the same conversation but separate checkouts. A reviewer may need just one excerpt and no write access. A useful answer may belong in the parent draft or deserve its own conversation. Make these independent decisions. Start with manual new tasks; do not change automatic questions, details, host calls or existing tasks. No automatic summarization, sending, merging or permission escalation.

## Baseline and reuse points

- [App](../../packages/web-shell/client/App.tsx) opens a manual draft, guards overload and coalesces creation by parent and tab. [SideTaskPanel](../../packages/web-shell/client/components/artifacts/SideTaskPanel.tsx) holds pending creation content in memory before creating the child session and sending its prompt as separate operations; this is not a durable queue.
- [DaemonClient](../../packages/sdk-typescript/src/daemon/DaemonClient.ts) serializes only `name` in the body. [Serve](../../packages/serve/src/routes/session.ts) handles `POST /session/:id/side-task` with `mutate()` and `withOwnerMutableSession`, passing the name and client identity to the owner's bridge. Adding fields only in the UI would silently lose intent.
- [Control plane](../../packages/acp-bridge/src/session/session-control-plane.ts) uses `branchSession`, allows a running parent, restores under `boundWorkspace` and sets `replayInheritedHistory: false`. [ACP](../../packages/acp-protocol/src/child/methods.ts) maps `sessionSideTask` to `qwen/control/session/side_task`. [CLI](../../packages/cli/src/acp-integration/acpAgent.ts) flushes and uses a write barrier when recording is available. [Core](../../packages/core/src/services/sessionService.ts) forks the active chain with `sourceType: 'side_task'` and parent `sourceId`. Hidden replay is not an empty model context. The side-task call selects neither a historical `atRecordId` nor a dedicated checkout or write policy.
- [SideTaskPanel](../../packages/web-shell/client/components/artifacts/SideTaskPanel.tsx) checks connection, catch-up and parent editor ownership, quotes one answer with `formatReplyQuoteBodyAsBlockquote` and appends via `insertText`. Opening an existing task retains its child identity; archive is reversible, not promotion or directory disposal.

## S8: what reaches the model

Choose before first send. Show both axes and the snapshot rule beside the draft. Freeze choices, text, attachments and selected excerpts on submit, not when opening the panel. Once created, show the effective choices as immutable. Changing them requires a new task.

- `inherit` (default): reuse the active-chain fork. The cut is the server's consistent read during creation after flush under the recording barrier, not the click, first inference or end of a running turn. Include eligible records already persisted at the cut, not buffered output, abandoned branches or later writes. Do not wait for the parent to finish or promise a complete turn. Record the source boundary with the fork; reject explicit inheritance if the engine cannot establish a consistent cut.
- `reference`: start a fresh child with only the side-task lineage record, not a fork. Freeze explicitly selected visible parent text at selection, show source and exact text for review, require a nonempty selection and include it once as quoted data in the ordinary first user message. No implicit attachment expansion, fetching by ID, hidden reasoning or live updates. A changed selection requires a new preview.
- `independent`: same fresh path without excerpts. Neither fresh mode loads parent history, summary, artifacts or a parent-derived title. Retain parent identity for listing and authorization, not prompt injection. Normal system instructions, project context and explicit user inputs still apply; conversation separation does not prevent reading shared files.

On confirmed pre-creation failure keep the draft; a new attempt takes a new server cut. After creation, failed delivery keeps the same child and frozen content for explicit resend, never a new fork. Reconcile ambiguous delivery before retry; do not promise recovery of unsaved inputs after reload.

## S9: where work runs and who may write

The workspace owns catalog, trust and routing. The child has a separate execution directory binding. Resolve both on the server; never take a path, repository, permission grant or owner from the browser. Enforce the intersection of workspace policy, caller authority, session policy and the selected restriction. Do not copy pending approvals or temporary grants. Recheck on attach, resume, takeover and policy changes.

- `shared` (default): use the parent's verified execution directory, including an existing managed checkout only if its lifetime can be pinned. Warn that edits are immediately visible and can conflict. The child borrows, never owns or deletes it. If equivalence cannot be established, reject the explicit option.
- `readOnly`: same live view, not a frozen file snapshot. Require an enforced read-only filesystem boundary for all execution plus a narrow read-tool allowlist. Keep service-owned transcripts outside the protected tree. Deny writes through shell, Git, file APIs, commands, hooks, extensions, MCP, delegated and background work; disable surfaces that cannot enforce the restriction before startup. Bind direct daemon operations to the same policy, including directory changes. Neither plan mode, approval nor UI hiding suffices. No capability without end-to-end enforcement; no claim that other sessions stop writing.
- `worktree`: initially trusted local Git only. Pin the parent's committed `HEAD` at allocation, display the revision and exclusion of dirty and untracked changes before proceeding; reject a changed base pending reconfirmation. This cut is independent of transcript time. Reuse [Git worktrees](../../packages/core/src/services/gitWorktreeService.ts) and [session bindings](../../packages/core/src/services/worktreeSessionService.ts) for a child-owned detached checkout under the managed root. Bind before loading instructions, tools or files. Never reuse the parent's ownership marker. Separate checkouts share Git metadata and are not a sandbox; no automatic write-back.

### Lifetime and failures

Reserve capacity and a child ID before allocation. Persist allocation intent, repository identity, base, canonical path and owner marker association before making the child usable. On restart reconcile incomplete allocations against Git registration and the session binding. A committed child with failed restore remains recoverable by ID; never attach it in the primary directory.

Closing a tab, detaching or archiving does not release a restorable checkout. Block parent cleanup while borrowers exist. On failed creation before commit or explicit disposal, serialize with restore and reuse [cleanup](../../packages/core/src/services/worktreeCleanup.ts) only after verifying exclusive ownership, containment, registration, unchanged base, no live users or jobs and no work to lose (including ignored files and unique commits). If dirty, unverifiable or removal fails, retain the binding and a visible `cleanupPending` record with reason and retry, even after catalog removal. Retry rechecks all conditions; never force, recursively delete an arbitrary path or report success on partial removal.

## Cross-layer contract and compatibility

1. Keep the old request and response unchanged for defaults and old callers. Advertise supported context/directory pairs and promotion separately per owner runtime and engine. Missing capabilities mean legacy behavior only. For explicit choices propose `POST /session/:id/side-task/v2` and `qwen/control/session/side_task_v2` so an older handler cannot ignore restrictions. Reuse admission and creation logic, not a second session manager.
2. Web Shell → SDK → Serve → bridge → ACP → CLI/core carries `name`, `contextMode`, `directoryMode`, `requestId` and optional confirmed `baseRevision`. Excerpts stay in the first prompt, not creation metadata or logs. Validate enums, combinations and revision at both transport boundaries. Resolve the live parent owner, check client, trust, capacity and generation before mutation and before returning. Unknown, draining or removed owners never fall back to primary.
3. Extend the normal result with `effectivePolicy` and applicable `snapshotRecordId` and `baseRevision`. Persist with child metadata, project through list/load, and enforce before any prompt even from an older client. Do not infer isolation from missing legacy metadata. SDK checks the echo before sending. Unsupported, denied, stale or mismatched results stop the flow; never retry as legacy. Engines unable to read the policy must refuse protected sessions; gate rollout on safe downgrade handling.
4. Bind `requestId` to owner, caller, source and operation with a durable result and parameter comparison. Reject changed parameters; on lost replies recover the same child or pending state. Do not duplicate allocation or automatically submit. Preserve existing overload and parent-switch guards. Do not log prompts or expose internal paths in diagnostics.

## S12: two explicit exits

### S12a: local batch quote into the parent draft

This slice implements the draft exit only. The selection is local to the currently selected side-task session; switching to another right-panel tab and back keeps the in-memory selection for that same side task, while changing the selected side task or parent session clears it. Each completed assistant answer can be selected from its existing footer action, and the selection preview preserves the order in which the user selected answers and uses the shared reply-quote preview formatter. The selection is not persisted across reloads. The existing single-answer quote action remains available and keeps its S4 behavior.

At confirmation, the client revalidates the connected child, the parent/workspace scope and the current non-shell parent editor before constructing all blockquotes and calling `insertText` once. A parent draft beginning with a shell or slash command rejects the whole batch without editing and shows the existing blocked notice; an oversized batch is rejected without truncation and shows a distinct length notice. The batch preserves existing draft text and attachments, never sends, queues or cancels a request, and uses no new backend protocol. A successful append clears the local selection; a rejected append keeps it available for removal or retry. Removing or clearing focused selection entries restores focus to the next/previous remove control, the removed answer's select control, or the panel root.

### S12b: collect answers across side tasks

Keep the single quote. A future slice may add a local selection per workspace and parent across connected children. It must capture completed assistant text, title and stable child/message identity, deduplicate by identity, preview in selection order and allow removal. It must exclude streaming, tools and reasoning, clear on owner switch, and revalidate every source and the owning non-shell editor at confirmation. Stale, disconnected or unavailable items must block the entire append until removed or reselected. S12a deliberately does not implement cross-task collection because changing the selected task clears its local selection.

Quote every title and body, including command-like lines, then append once at the end using the existing editor path. Preserve draft text, attachments and selection; never target the focused split by default. Reject oversized batches without truncation or partial edits. Clear only after insertion; deferred reveal may focus but never write. No model call, enqueue, cancellation or new server API.

### Promote as an independent copy

Prefer a new top-level ID over rewriting lineage in place. Label the action as a copy. Preview history scope, destination and directory differences. Initially allow only idle, unarchived `shared` children in the stable workspace root, without pending approvals, prompts or jobs. Block borrowed temporary roots, read-only and isolated tasks until policy and lifetime transfer are defined.

Propose `POST /session/:id/side-task/promote` on the child owner with `requestId` and `expectedHead`. Recheck lineage, access to source and destination, idle state and head under a mutation lock. Reuse ordinary branch persistence and restore through the bridge only if they can preserve these checks and policy. Copy the active chain including inherited context that may become visible; require explicit confirmation. Strip side-task membership, preserve provenance separately and never copy grants, live jobs or directory ownership. No cross-workspace move.

Return the new session ID, refresh both catalogs and open only if the owner is still current. The original stays intact and independently archivable. Before commit, failure leaves no visible copy; after commit, restore failure returns the recoverable ID. Retry by the same operation key, not another copy. Never send a prompt as part of promotion.

## Staged acceptance

1. **S12a draft:** component tests and desktop/narrow Chromium flows select two completed answers from the selected side task, remove one, and append once; the desktop flow also preserves parent draft text and attachments. Switch owner or enter shell mode before confirmation: zero edits and the selection remains; a rejected command or oversized batch reports visible command or length feedback. Assert zero prompt and cancel requests. Verified by the focused Vitest suite and the desktop/narrow Chromium flow on 2026-12-31. Cross-task collection remains S12b.
2. **S8 with shared execution:** protocol fixtures cover old/new clients, unsupported engines and secondary workspaces. Inspect persisted history and first model input using distinct markers before opening, before the cut and after it. Verify only eligible history, exactly the selected excerpt or neither, including after restore. Race a running parent, duplicate submit, lost response and resend; one child, no silent fallback.
3. **S9 independently gated:** real temporary repositories verify shared visibility, pinned clean checkout, dirty parent exclusion and unchanged parent files. Exercise write paths including direct APIs and restart under read-only; any unguarded path blocks release. Inject allocation, restore and cleanup failures, active borrowers and changed markers; prove retention and safe retry.
4. **S12 copy last:** race promotion with new messages, archive and duplicate requests. Verify one top-level copy, correct history disclosure, unchanged child, no grant transfer and recovery after restart. Reject unsupported directories and stale owners without mutation.

## Open decisions

- Is a completed-turn or historical checkpoint needed beyond the creation cut? What limits and redaction rules apply to excerpts and batches?
- Which engines and platforms can enforce read-only and safe downgrade? Who handles retained checkout quotas and manual recovery?
- Is copy semantics sufficient, or must promotion preserve the ID, exclude inherited history or transfer a checkout? Keep those variants disabled pending a separate ownership and migration decision.
