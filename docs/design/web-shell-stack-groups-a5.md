# Web Shell Stack groups (A5)

[English](web-shell-stack-groups-a5.md) | [简体中文](web-shell-stack-groups-a5.zh-CN.md)

## Gap and scope

Session Overview already groups stacks. A chain shows order but leaves dependencies between siblings unclear. Use the existing position popover on Stack group headers in both desktop and mobile lists. No new entry, managed-host imports, daemon calls, polling or sample data in production.

## Design

Render `OverviewStackGroup.tsx` on demand in `packages/web-shell/client/components/overview`. Keep the supplied `SessionCard` order. Label both direct adjacency lists separately, resolving names only within the filtered group. Never infer edges from positions. Use shared buttons to pass the original card and exact delivery PR binding back to the host. The component does not select a workspace, open URLs or derive readiness.

When session names repeat, reuse the overview's distinguishing suffix on each row, its button and all references to that session. Keep missing or ambiguous IDs anonymous. If a validated delivery PR number appears in different repositories in the visible group, include the host and repository in both the visible and accessible labels. The overview catalog supplies the action text.

Sidebar, overview and lifecycle exclude `source: review` and `role: review` or `verify` from PR evidence without removing independent Git or explicit edges. Validate saved `/checks` links against the PR number and open the parent PR without query or fragment. Use lowercase `/pull/` for navigation and preserve the selected host and repository, including `github.com`, in file and decision requests. A console returning `void` handles the action. Only refusal or absence needs external fallback.

The optional A4 input contains summary and ordered edge display fields, not candidate data. Preserve repeated edges and use supplied localized labels and reasons for `unknown`, `blocked` and `satisfied`. A validated exact prerequisite can show its number as plain text without an owner. Only name a unique visible external owner in the same workspace. Without a summary, show topology only.

## Verification and handoff

Test a diamond with same-named branches, absent members, same-numbered PRs in different repositories, absent actions and empty input. Check wrapping and 44px touch targets in a narrow browser and keyboard use on desktop. Pass only filtered `groupMembers` to the group header; leave expanded rows, selection, bulk controls, pagination and the sub-session entry intact. Exclude ambiguous workspace IDs and review/verification PR evidence before deriving the overview graph. Reuse session navigation and the workspace PR console with external fallback. Verify hidden members cannot be opened from grouped details and managed-host stays isolated. Production omits verdicts until the scoped A4 inputs are wired.
