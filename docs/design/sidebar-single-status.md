# One activity indicator per sidebar session

[English](sidebar-single-status.md) | [简体中文](sidebar-single-status.zh-CN.md)

## Problem and scope

Desktop rows repeat activity on both edges. Use the left slot across desktop and touch, including Managed running rows. Keep badges, actions, archive eligibility and daemon data unchanged.

## Decisions

WebShellSidebar uses a starting spinner, then a pulsing orange approval or yellow question dot, slow teal background dot, static blue unread dot or pulsing green work dot. Idle is blank. A teal outline indicates concurrent background work. Keep the attention text and name activity once. SessionRowMeta retains a right spinner only when the left slot cannot express activity (unread plus active work). Respect reduced motion.

The expanded dots, attention chips and collapsed rail share `--session-approval-color` and `--session-question-color`. Chip backgrounds tint the text color. The background dot and concurrent outline share `--session-background-color`. Define all three on the app root so themes can override them and the defaults follow the theme foreground.

## Acceptance

Check both layouts and Managed parity, accessible names, transitions, mixed activity, unread fallback and existing row actions. Verify matching colors and readable chips in light and dark themes, then override each token independently. No open questions.
