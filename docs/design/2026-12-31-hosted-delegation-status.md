# Hosted: check this Session's delegations (S2)

[English](2026-12-31-hosted-delegation-status.md) | [简体中文](2026-12-31-hosted-delegation-status.zh-CN.md)

## Problem and scope

At `7da8726f248c1`, [cross-Workspace delegation](2026-12-29-managed-cross-workspace-delegation.md) can return a task ID before the target is confirmed. A failed or stopped `sent` task has no result notification. Calling `create_sub_session` again sends another prompt. The ordinary Daemon's query is not a Hosted tool. Neither local opt-in (D12) nor destination working directory selection (D9) supplies this read.

## Decision

Declare the existing `list_sub_sessions` name as a Hosted native tool with exactly `{}` as input. Only a root Turn with current delegation admission can use it. Respect the profile, plan mode, tool restrictions and permission rules. Recheck the grant before reading, including after a resident reload. Suppressing child agents alone does not disable an independently granted delegation. A denied call grants nothing; a refused target already recorded by this parent remains visible as failed.

Read only the latest `child_run` revisions in the calling Session's authority. Use `HostedChildChains.delegations()` and match `ownerScopeId` to the Session ID **before** limiting the list. Return `{tasks: [{taskId, status}], truncated}` in reverse launch order, capped at `MANAGED_CHILD_LIMITS.maxLaunchesPerScope` (64). Use the same opaque task ID as the launch. Map `admitted` to `unconfirmed` (intent or dispatch without proof); keep `running`, `settled`, `failed` and `cancelled`. `settled` means a result was recorded, not that it was delivered or correct. A failure can also have `execution: 'settled'`. A read fault is a generic tool error, not an empty list.

## Authorization and replay

Use the existing Hosted native batch, permissions, Hooks, approval Action, audit and committed result replay. Do not pre-approve the tool. Register the name for capture and recovery and validate both saved inputs as empty. An argument-free read needs no Java `PREVIEW_TOOLS` entry: that set controls input previews, not tool authorization. Keep the pinned create declaration unchanged. No new durable fields, ACP method, runtime operation, target lookup or Daemon fallback. A snapshot can lag the relay; never infer that missing evidence licenses a retry.

## Acceptance

Verify model discovery, revocation, child and policy denials, strict input, approval recovery and a cold reload after failure. Check mixed owners and run kinds, 0/64/65 entries, faults and exact fields. No prompts, target IDs, paths, credentials, results or raw errors. The read does not launch, wait, approve, consume, notify or modify a task. No change to same-Workspace work, Java, launch configuration or UI.
