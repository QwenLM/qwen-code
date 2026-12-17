# One activity indicator per sidebar session

[English](sidebar-single-status.md) | [简体中文](sidebar-single-status.zh-CN.md)

## Problem and scope

Desktop rows repeat activity on both edges. Use the left slot across desktop and touch, including Managed running rows. Keep badges, actions, archive eligibility and daemon data unchanged.

## Decisions

WebShellSidebar uses a starting spinner, then a pulsing orange approval or yellow question dot, slow teal background dot, static blue unread dot or pulsing green work dot. Idle is blank. A teal outline indicates concurrent background work. Keep the attention text and name activity once. SessionRowMeta retains a right spinner only when the left slot cannot express activity (unread plus active work). Respect reduced motion.

## Acceptance

Check both layouts and Managed parity, accessible names, transitions, mixed activity, unread fallback and existing row actions. No open questions.
