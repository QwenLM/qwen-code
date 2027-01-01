# Retarget a dependent PR in Web Shell

[English](stack-retarget.md) | [简体中文](stack-retarget.zh-CN.md)

## Problem and scope

The upstream sync card can contact a downstream session, but its owner must find the upstream first. R1/R2 add a chat bar and a sidebar shortcut, not automatic Git operations, bulk actions or a new daemon endpoint.

## Design

Reuse `session-stack-lifecycle.ts` against loaded workspace sessions. Require a merged parent, an active delivery PR still targeting its head and a known, distinct destination in the same repository. Missing evidence hides the action. `WebShellSidebar` shows the transition and opens the dependent session. `App.tsx` hosts confirmation there, so the request goes to the correct conversation without editing the draft. Dispatch is not proof of a changed base. Refreshing the PR removes a satisfied action.

## Acceptance and limits

Check desktop and mobile, keyboard access, cancellation, one confirmed request, refusal, non-default destinations and already retargeted PRs. A parent outside the loaded catalog may be missed. No outstanding decisions for R1/R2.
