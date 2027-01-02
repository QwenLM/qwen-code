# Retarget a dependent PR in Web Shell

[English](stack-retarget.md) | [简体中文](stack-retarget.zh-CN.md)

## Problem and scope

The upstream sync card can contact a downstream session, but its owner must find the upstream first. R1/R2 add a chat bar and a sidebar shortcut, not automatic Git operations, bulk actions or a new daemon endpoint.

## Design

Reuse `session-stack-lifecycle.ts` against loaded workspace sessions. Require a merged parent, an active delivery PR still targeting its head and a known, distinct destination in the same repository. Check matching PR heads even when the owning session has no local branch metadata. If the branch matches multiple PRs, only the selected delivery's own exact dependency can disambiguate them. Hide the action for conflicting snapshots of that dependency. Session IDs only determine navigation order.

`WebShellSidebar` uses each workspace's own loaded sessions to show the transition and open the dependent session. `App.tsx` hosts confirmation there, so the request goes to the correct conversation without editing the draft. A removable request stays queued even after daemon admission. Successful removal restores confirmation. The session and message IDs identify the request even if the workspace path changes while the session is away. Delivery leaves a sent receipt, which does not prove a base change. Refreshing the PR removes a satisfied action.

## Acceptance and limits

Check desktop and mobile, long branch names, keyboard access, cancellation, one confirmed request, refusal, non-default destinations and already retargeted PRs. Test reused branches in both session and PR orders, unpinned stacks in two workspaces, and removal followed by retry and delivery during an active turn. A confirmed removal must also restore retry if the user switches sessions before the reply. A parent outside the loaded catalog may be missed. No outstanding decisions for R1/R2.
