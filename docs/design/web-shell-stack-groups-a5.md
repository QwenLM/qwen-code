# Web Shell Stack groups (A5)

[English](web-shell-stack-groups-a5.md) | [简体中文](web-shell-stack-groups-a5.zh-CN.md)

## Gap and scope

Session Overview already groups stacks. A chain shows order, not which siblings depend on one another. This slice adds an internal presentation component and tests only. No overview entry, managed-host imports, daemon calls, polling or sample data in production.

## Design

Render `OverviewStackGroup.tsx` once per authorized group in `packages/web-shell/client/components/overview`. Keep the supplied `SessionCard` order. Label both direct adjacency lists separately, resolving names only within the group. Never infer edges from positions. Consume the display fields of A4's summary and ordered edges, not its candidates. Show `unknown`, `blocked` and `satisfied` with supplied localized labels and reasons, preserving repeated edges. Without a summary, show topology only. Use session names rather than guessing a PR for an edge. Use shared buttons to pass the original card and exact PR binding back to the host. Do not select a workspace, open URLs or derive readiness here.

## Verification and handoff

Test a diamond, absent members, multiple bindings, absent actions and empty input. Check wrapping and 44px touch targets in a narrow browser and keyboard use on desktop. The A4 interface, localized direction labels, authorization and routing remain integration work; keep the sub-session entry independent. Verify real navigation and managed-host exclusion again after wiring.
