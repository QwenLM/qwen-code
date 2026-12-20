# Workspace reload during trust reconciliation

[English](workspace-reload-reconciliation.md) | [简体中文](workspace-reload-reconciliation.zh-CN.md)

## Problem

A failed runtime rebuild leaves a workspace blocked. Fixing an unrelated setting can leave the trust revision unchanged. Both reload endpoints requested a manual check but immediately looked up the blocked runtime. The caller received 503 while the check recovered the workspace, and the requested reload never ran.

## Request handling

Both endpoints wait up to five seconds for the existing policy monitor. Multiple requests share its drain. This limit bounds HTTP latency if another workspace stalls. Timeout returns 503 with Retry-After and lets the monitor finish without dispatching a late reload.

Pin the registration before waiting, then validate the active generation, trust and client identity against the current runtime. Keep the primary embed's existing trust policy. A rejected monitor request leaves the registry authoritative. An inactive workspace returns 503 and revoked trust returns 403. Invalidate the features cache only after a successful reload on an open generation.

## Verification

Exercise both routes with a failed rebuild and an unchanged revision. The first request after repair must return the service result. Check revocation, ongoing failure, timeout, client validation and session history after recovery.
