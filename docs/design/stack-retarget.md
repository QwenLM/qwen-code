# Retarget a dependent PR in Web Shell

[English](stack-retarget.md) | [简体中文](stack-retarget.zh-CN.md)

## Problem and scope

The upstream sync card can contact a downstream session, but its owner must find the upstream first. R1/R2 add a chat bar and a sidebar shortcut, not automatic Git operations, bulk actions or a new daemon endpoint.

## Design

Reuse `session-stack-lifecycle.ts` against loaded workspace sessions. Require a merged parent, an active delivery PR still targeting its head and a known, distinct destination in the same repository. If the branch matches multiple PRs or conflicting snapshots, hide the action unless an exact PR dependency resolves the ambiguity. Session IDs only determine navigation order.

`WebShellSidebar` uses each workspace's own loaded sessions to show the transition and open the dependent session. `App.tsx` hosts confirmation there, so the request goes to the correct conversation without editing the draft. A removable request stays queued even after daemon admission. Successful removal restores confirmation. Delivery leaves a sent receipt, which does not prove a base change. Refreshing the PR removes a satisfied action.

## Acceptance and limits

Check desktop and mobile, keyboard access, cancellation, one confirmed request, refusal, non-default destinations and already retargeted PRs. Test reused branch names in both session ID orders, unpinned stacks in two workspaces, and removal followed by retry and delivery during an active turn. A parent outside the loaded catalog may be missed. No outstanding decisions for R1/R2.
