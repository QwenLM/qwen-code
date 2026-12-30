# Plan Shell approval policy

[English](2026-12-03-plan-shell-approval-policy.md) | [简体中文](2026-12-03-plan-shell-approval-policy.zh-CN.md)

## Problem and scope

Issue #19035: an unclassified planning Shell command always requests one-time approval, ignoring the user's selected YOLO or Auto policy. Both the CLI scheduler and ACP Session implement this behavior.

This updates the unknown-command routing in [the original Plan Shell design](2026-07-17-plan-mode-shell-routing.md); its exact one-time capability remains the manual approval path.

Reading a file outside the workspace should produce the same approval decision whether the user selects Full Access (YOLO) before entering Plan or explicitly requests it in Plan.

## Decision

Keep Plan active and retain its deterministic rejection of state-modifying Shell commands. For Shell and Monitor permission decisions, resolve the selected execution policy from `planExecutionMode`, falling back to `prePlanMode`. YOLO uses its normal automatic approval; Auto uses its existing classifier, denial tracking, and manual fallback. Default and Auto Edit retain Plan's one-time confirmation for unknown commands.

The built-in Read group (`read_file`, `zoom_image`, `list_directory`, `glob`, `grep_search`) uses the same policy order. An explicit selection in Plan takes priority over the previous mode. If neither is available, use Default. Only YOLO turns the default prompt for an external read into an allow decision. Explicit ask and deny rules still apply afterward. This change excludes sessions with host-managed text I/O, MCP tools and tools listed in `permissionsAllowOnly`. Plan approval and questions still require user interaction.

Under the same conditions, built-in `web_search` and `web_fetch` skip the default prompt. Queries, URL paths and parameters can leave the workspace. Search provider checks, fetch network policy and explicit permission rules still apply. MCP tools with matching names do not receive this grant.

For model-invoked skills, the same default grant applies only to available text-only skills without hooks or `allowedTools`. Check the policy again after loading and use the exact content checked. Command fallbacks and skills with hooks or tool grants retain their existing approval path. Each subsequent tool call has its own permission check.

Explicit denies, user-interaction requirements, hooks, trust, sandbox and host guards retain precedence. Do not mutate the session mode to run a command. Existing exact-invocation and mode-revision validation applies to manual approvals; automatic Auto decisions must also be rejected if the captured Plan context changes while classification is pending.

The snapshot includes the selected execution policy. Changing that policy inside Plan increments its approval revision and resets Auto denial tracking; reselecting the same effective policy, including an implicit pre-Plan fallback, preserves both and does not emit a mode-change notification. Validate the captured Plan context before applying an Auto classification result to denial tracking or PermissionDenied hooks, and revalidate after awaited hooks before proceeding. Auto's dangerous allow-rule stripping follows the effective policy across Plan entry, cold initialization, policy changes and exit. Derived configs copy the selected Plan policy and retain their shared permission-manager lease until they leave effective Auto or are cleaned up; a parent in Plan with Auto selected continues to own its strip state.

## Validation

Exercise all five tools with both explicit and inherited YOLO. External reads should proceed without an extra prompt. Selecting Default in Plan after YOLO should restore the prompt. Verify that explicit Read ask and deny rules still apply on both paths.

With local fixtures, exercise web search, fetch and text-only skill loading through both YOLO paths. Check that Default still prompts, explicit ask and deny rules work, and skills with hooks or tool grants still need approval.

Agent, worktree, subagent, external-executor and Workflow schema wrappers delegate the selected policy to their approval-state owner, including after exits and re-entry. Plain derived configs retain their own-property isolation. The shared permission manager tracks root and child Auto owners separately and restores dangerous rules only after the last owner releases them; mode-change notices describe that lifetime. Plan-required confirmation takes precedence over Auto-Edit's edit-shaped approval. When a PermissionRequest hook supplies that approval, apply its permitted permission updates in both CLI and ACP. Tool hooks continue to report the session mode (`plan`) consistently in CLI and ACP, including successful and failed execution.

Reproduce through the public ACP interface with a controlled model, selecting YOLO/Auto before Plan. Cover CLI scheduler and ACP routing: YOLO executes an unknown investigation command without a dialog; Auto reaches its classifier and respects allow, block and fallback outcomes; Default still asks. State-modifying commands and explicit denies stay blocked. Questions and final plan approval still wait. Verify mode changes during classification and execution-policy changes while Plan stays active. Run affected unit tests, build, bundle, typecheck, lint and formatting checks. Controlled-model evidence does not imply real-provider or Desktop acceptance.
