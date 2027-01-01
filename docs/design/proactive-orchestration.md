# Proactive delegation

[English](proactive-orchestration.md) | [简体中文](proactive-orchestration.zh-CN.md)

## Problem and scope

The deferred catalog named `create_sub_session` without saying when it helps, and the `agent` summary emphasized explicit requests. Even after adding generic parallel guidance, real-model evaluation showed models often fell back to parallel file writes or manual `git worktree add` instead of delegating to persistent sub-sessions. The goal is to encourage persistent sub-sessions and stacked worktrees where the runtime actually supports them, without requiring keywords, changing permissions or tool defaults, adding a scheduler, or authorizing publication.

## Decisions

- **Capability-gated system prompt (`core/prompts.ts`, `core/client.ts`, `config/config.ts`, `cli/.../Session.ts`)**:
  - Track `localSubSessionReachable` on the session prompt surface: `true` only when a local Daemon sub-session spawner is wired and `create_sub_session` is directly declared, or reachable through the deferred-tool bridge in Direct mode (Code Mode returns early from its separate guidance branch and stays unchanged). Because `registerCreateSubSessionTool` runs after `startChat`, it refreshes both the startup reminder and the system instruction after `setTools()` (including after the batched `setTools()` in `acpAgent.ts` when `deferSetTools: true`), so the first model request sees the gated policy.
  - For a main session with the local tool reachable, the Daemon checks child ancestry against the owning workspace’s nesting policy on creation, load and resume. At the limit or with unverifiable ancestry, private ACP metadata suppresses recommendations for further persistent delegation. Keep generic parallel guidance if temporary agents are available. Dispatch still checks depth independently.
  - Where delegation is available, prefer `create_sub_session` for independent features, fixes and PRs. Keep small, coupled or explicitly solo work local. In Git projects prefer `isolation: "worktree"` and verify the upstream commit before using `baseSessionId` or `baseRef`. In standalone sessions recommend ordinary local delegation and omit worktree and stacking options.
  - With chat recording enabled, use `completion: "sent"` with `notifyOnCompletion: true` for independent asynchronous work. With recording disabled, recommend `completion: "first-turn"` to receive the result directly.
  - When `localSubSessionReachable` is `false` (plain CLI, Managed Hosted cross-Workspace sessions, disabled/unbridged tool), fall back to the concise runtime-neutral guidance if delegation is reachable, and never mention Daemon-only flags (`isolation: "worktree"`, `notifyOnCompletion`, `baseSessionId`, `baseRef`). Non-main sessions receive neither block.
- **Tool descriptions (`tools/agent/agent.ts`, `tools/create-sub-session.ts`)**:
  - Update `agent`'s first line to include substantial independent tasks, parallel checks, and reviews.
  - Enable `alwaysListsWhenToUse` on `create_sub_session`, keeping the catalog line within 160 characters. Both the catalog line and the full description respect the same restrictions as the system prompt. Retain one owner per PR, verified-commit stacking and the need for publication authorization where applicable.
- **Non-goals**: No changes to Managed Hosted schema (`hosted-session-delegation.ts`), Code Mode, permissions, tool default values, PR binding, or `packages/qwen/src/acp/daemon-sub-sessions.ts` (parallel harness entry without `notifyOnCompletion`).

## Verification

- Compare the first system instruction, deferred catalog and full tool description at the default depth, at depth two, in standalone sessions and with chat recording off. Confirm supported calls return results and forced unsupported calls are still refused.
- Unit tests cover prompt capability gating (Daemon vs Hosted/CLI vs disabled vs non-main, preserving existing prompt-length regression checks), `LlmClient` spawner/bridge gating and refresh, `registerCreateSubSessionTool` instruction refresh, and `create_sub_session` catalog budget.
- Isolated bundle probes verify first-request payloads: Headless receives only the neutral guidance and `agent` catalog line; Daemon (`qwen serve`) receives the explicit Daemon orchestration rules and the `create_sub_session` catalog line.
- Real-model A/D evaluation on disposable isolated Git fixtures (without parallel/sub-session keywords) compares original baseline (A) against explicit precedence (D), plus an end-to-end live `qwen serve` run verifying real worktree creation, upstream commit ancestry, independent tests, local commits, completion notifications, and parent convergence.
