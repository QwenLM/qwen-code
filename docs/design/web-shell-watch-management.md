# Inspect and manage PR watches in Web Shell

[English](web-shell-watch-management.md) | [简体中文](web-shell-watch-management.zh-CN.md)

## Problem and scope

Active pills navigate immediately, decisions are collapsed and the flat list mixes stopped watches with live work. Change presentation and routing checks only. No new requests per row, bulk actions, header or badge aggregation changes, or timeline implementation.

## Design

- `AutofixPrActionButton` opens a modal popover or a narrow-screen bottom sheet (switching reactively with the viewport query) without firing the parent navigation callback. Keep the parent alive while inspecting. Only explicit navigation invokes the existing owner lookup, falling back to management. Only a verified local session — matching the watch in its own workspace list within the same clone root (including sibling linked worktrees) — may dispatch directly, displaying its own workspace path; keep idle resume and management controls.
- Reuse `AutofixPrWatchSummary` in both views, expand human decisions before actions and show recorded settings alongside timing and push budget. Missing settings are not negative answers.
- `AutofixPrWatchesDialog` groups by clone and PR, then prioritizes attention (human, idle, abandoned or unscheduled), fixing and watching. Merged, closed or ended overrides historical decisions and starts collapsed. Counts filter the list; search includes repository, number and cached session title. Session PR bindings have no PR title field. Show cached checks and reviews only for matching workspace, session and PR URL; these snapshots may lag GitHub. Do not infer ownership from bindings. Match scheduled tasks by clone, tick and session.

## Acceptance

Verify desktop keyboard and mobile touch open, dismissal and focus, visible decisions, search and terminal expansion in Playwright. Unit-test clone isolation, dispatch and fallback. Keep scheduled task cards compatible. No open protocol questions.
