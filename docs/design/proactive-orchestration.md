# Proactive delegation

[English](proactive-orchestration.md) | [简体中文](proactive-orchestration.zh-CN.md)

## Problem and scope

The deferred catalog named `create_sub_session` without saying when it helps, and the `agent` summary emphasized explicit requests. Even after adding generic parallel guidance, real-model evaluation showed models often fell back to parallel file writes or manual `git worktree add` instead of delegating to persistent sub-sessions. The goal is to encourage persistent sub-sessions and stacked worktrees where the runtime actually supports them, without requiring keywords, changing permissions or tool defaults, adding a scheduler, or authorizing publication.

## Decisions

- **Capability-gated system prompt (`core/prompts.ts`, `core/client.ts`, `config/config.ts`, `cli/.../Session.ts`)**:
  - Track `localSubSessionReachable` on the session prompt surface: `true` only when a local Daemon sub-session spawner is wired and `create_sub_session` is directly declared, or reachable through the deferred-tool bridge in Direct mode (Code Mode returns early from its separate guidance branch and stays unchanged). Because `registerCreateSubSessionTool` runs after `startChat`, it refreshes both the startup reminder and the system instruction after `setTools()` (including after the batched `setTools()` in `acpAgent.ts` when `deferSetTools: true`), so the first model request sees the gated policy.
  - When `mainSession && localSubSessionReachable`, state explicit tool precedence: prefer `create_sub_session` for independent features, fixes, and PRs; prefer `isolation: "worktree"` over manual `git worktree`; use `completion: "sent"` with `notifyOnCompletion: true` for independent asynchronous work; verify the upstream commit before using `baseSessionId` or `baseRef`; do not substitute parallel file edits or manual Git worktrees; keep small, coupled, or explicitly solo work local.
  - When `localSubSessionReachable` is `false` (plain CLI, Managed Hosted cross-Workspace sessions, disabled/unbridged tool), fall back to the concise runtime-neutral guidance if delegation is reachable, and never mention Daemon-only flags (`isolation: "worktree"`, `notifyOnCompletion`, `baseSessionId`, `baseRef`). Non-main sessions receive neither block.
- **Tool descriptions (`tools/agent/agent.ts`, `tools/create-sub-session.ts`)**:
  - Update `agent`'s first line to include substantial independent tasks, parallel checks, and reviews.
  - Enable `alwaysListsWhenToUse` on `create_sub_session` with a <=160-character first line stating preference for `create_sub_session` and isolated/stacked worktrees over sequential local implementation; keep one-owner-per-PR, async worktree guidance, verified-commit stacking rules, and non-authorization of publication in the tool description.
- **Non-goals**: No changes to Managed Hosted schema (`hosted-session-delegation.ts`), Code Mode, permissions, tool default values, PR binding, or `packages/qwen/src/acp/daemon-sub-sessions.ts` (parallel harness entry without `notifyOnCompletion`).

## Verification

- Unit tests cover prompt capability gating (Daemon vs Hosted/CLI vs disabled vs non-main, preserving existing prompt-length regression checks), `LlmClient` spawner/bridge gating and refresh, `registerCreateSubSessionTool` instruction refresh, and `create_sub_session` catalog budget.
- Isolated bundle probes verify first-request payloads: Headless receives only the neutral guidance and `agent` catalog line; Daemon (`qwen serve`) receives the explicit Daemon orchestration rules and the `create_sub_session` catalog line.
- Real-model A/D evaluation on disposable isolated Git fixtures (without parallel/sub-session keywords) compares original baseline (A) against explicit precedence (D), plus an end-to-end live `qwen serve` run verifying real worktree creation, upstream commit ancestry, independent tests, local commits, completion notifications, and parent convergence.
