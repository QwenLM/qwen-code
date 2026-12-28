# Implement a plan in a fresh sub-session

[English](plan-sub-session.md) | [简体中文](plan-sub-session.zh-CN.md)

## Problem and scope

Approving a plan in Web Shell resumes the planner with its conversation and research. A user may want those details for a follow-up, or want implementation to start with only the approved plan. Clearing the conversation would lose the planner's work.

Offer a third action alongside continuing to plan and implementing here when a daemon can create a local sub-session. Preserve the existing keyboard default. Keep the current model and reasoning selection policy. Standalone CLI, teammate approval and the public `create_sub_session` tool schema stay unchanged.

## Decisions

- **Approval.** When both destinations are available, Web Shell's `ToolApproval` reuses the approval split button. The main action runs here. Its arrow opens a menu with both destinations and their execution permission. Opening or dismissing the menu submits nothing. Continue planning stays separate and keeps initial focus. The ACP permission adapter carries the choice with the execution mode the user saw. The bridge binds the choice to this live prompt, plan text, directory and mode. A model cannot supply a permission override.
- **Dispatch.** After the normal approval and revision checks in `exitPlanMode.ts`, send the complete plan with a short implementation instruction. Use the existing local `sent` path in `create-sub-session.ts`. Check the parent link, working directory and execution permission before dispatch. The child receives normal project instructions, tools and memory. Parent messages and research are excluded unless quoted in the plan itself. The working tree is shared.
- **Completion.** End the parent turn in Plan mode. Record the final tool result as `tool_loop_end` and mark the same call complete in the live chat so that session recovery cannot restart implementation. Suppress completion notifications that would start another parent turn. Only the Web Shell pane that chose the action opens the child on a successful matching tool result. History replay or a user navigating away must not redirect the user.

## Risks and verification

If the plan approval becomes stale before the vote is accepted, the voting client receives a negative acknowledgement. The mediator records a cancellation and sends that outcome to the ACP caller and to clients observing or replaying the event.

Stale approvals, cancellations and failed launches must never fall back to implementing in the parent. Show failures in the planner so the user can request approval again. Retain the usual delegation limits. Check approval binding, first prompt dispatch, cancellation and replay in focused tests. With a controlled model, verify all three actions, the exact child input, a single implementation turn, parent state and navigation. Inspect desktop and narrow layouts in both themes.

## Open questions

None for this change. Explicit model and reasoning choices are deferred.
