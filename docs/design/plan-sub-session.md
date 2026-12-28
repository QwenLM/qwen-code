# Implement a plan in a fresh sub-session

[English](plan-sub-session.md) | [简体中文](plan-sub-session.zh-CN.md)

## Problem and scope

Approving a plan in Web Shell resumes the planner with its conversation and research. A user may want those details for a follow-up, or want implementation to start with only the approved plan. Clearing the conversation would lose the planner's work.

Offer a third action alongside continuing to plan and implementing here when a daemon can create a local sub-session. Preserve the existing keyboard default. Keep the current model and reasoning selection policy. Standalone CLI, teammate approval and the public `create_sub_session` tool schema stay unchanged.

## Decisions

- **Approval.** When both destinations are available, Web Shell's `ToolApproval` renders a responsive footer (`PlanApprovalFooter`) with execution approval mode, model, and reasoning effort controls alongside the split execution button and continue planning. Choosing a different model or reasoning effort switches the execution target to the new sub-session (with a reset option) so the parent session model stays unchanged; switching back to the current session restores the displayed model and effort. Opening or dismissing any menu or popover submits nothing, and Escape closes only the active overlay. Continue planning stays separate and keeps initial focus. The ACP permission adapter carries `expectedPlanExecutionMode` plus any human-selected `planExecutionMode`, `subSessionModel`, and `subSessionReasoningEffort`. The bridge binds the choice to this live prompt, plan text, directory and mode. A model cannot supply permission, model, or reasoning overrides.

  The approval footer uses the composer's picker rows, icons, and reasoning controls. It opens anchored pickers on desktop and bottom sheets on touch devices or in narrow windows. Choices stay local to the card until the user confirms execution. The footer fits on one row at wide card widths, two aligned rows at medium widths, and three rows with full-width actions at narrow widths.

- **Dispatch.** After the normal approval and revision checks in `exitPlanMode.ts`, send the complete plan with a short implementation instruction. Use the existing local `sent` path in `create-sub-session.ts`. Check the parent link, working directory and execution permission before dispatch. The child receives normal project instructions, tools and memory. Parent messages and research are excluded unless quoted in the plan itself. The working tree is shared.
- **Completion.** End the parent turn in Plan mode. Record the final tool result as `tool_loop_end` and mark the same call complete in the live chat so that session recovery cannot restart implementation. Suppress completion notifications that would start another parent turn. Only the Web Shell pane that chose the action opens the child on a successful matching tool result. History replay or a user navigating away must not redirect the user.

## Risks and verification

If the plan approval becomes stale before the vote is accepted, the voting client receives a negative acknowledgement. The mediator records a cancellation and sends that outcome to the ACP caller and to clients observing or replaying the event.

Stale approvals, cancellations and failed launches must never fall back to implementing in the parent. Show failures in the planner so the user can request approval again. Retain the usual delegation limits. Check approval binding, first prompt dispatch, cancellation and replay in focused tests. With a controlled model, verify all three actions, the exact child input, a single implementation turn, parent state and navigation. Inspect desktop and narrow layouts in both themes.

## Open questions

None for this change. Explicit execution approval mode, model, and reasoning choices are sourced strictly from the human permission vote.
