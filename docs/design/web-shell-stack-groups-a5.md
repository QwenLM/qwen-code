# Web Shell Stack groups (A5)

[English](web-shell-stack-groups-a5.md) | [简体中文](web-shell-stack-groups-a5.zh-CN.md)

## Gap and scope

Session Overview already groups stacks. A chain shows order but leaves dependencies between siblings unclear. This slice adds an internal presentation component, reuses the overview's session naming logic and localizes its actions. It adds no overview entry, managed-host imports, daemon calls, polling or sample data in production.

## Design

Render `OverviewStackGroup.tsx` once per authorized group in `packages/web-shell/client/components/overview`. Keep the supplied `SessionCard` order. Label both direct adjacency lists separately, resolving names only within the group. Never infer edges from positions. Consume the display fields of A4's summary and ordered edges, not its candidates. Show `unknown`, `blocked` and `satisfied` with supplied localized labels and reasons, preserving repeated edges. Without a summary, show topology only. Use session names rather than guessing a PR for an edge. Use shared buttons to pass the original card and exact PR binding back to the host. Do not select a workspace, open URLs or derive readiness here.

When session names repeat, use the same distinguishing suffix on each row, its button and all references to that session. Keep missing or ambiguous IDs anonymous. If delivery PR numbers repeat on a row, include the host and repository in both the visible and accessible labels. The overview catalog supplies the action text. The host localizes the group title, directions, states and reasons because it supplies the dependency vocabulary. The evaluator returns codes.

## Verification and handoff

Test a diamond with same-named branches, absent members, same-numbered PRs in different repositories, absent actions and empty input. Check wrapping and 44px touch targets in a narrow browser and keyboard use on desktop. The A4 interface, localized direction labels, authorization and routing remain integration work. Keep the sub-session entry independent. Verify real navigation and managed-host exclusion again after wiring.
