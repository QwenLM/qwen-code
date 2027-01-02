# Local team sessions and operation audit

[English](managed-team-sessions.md) | [简体中文](managed-team-sessions.zh-CN.md)

## Scope

This layer extends [workspace grants](managed-team-workspaces.md) with session lists, read-only transcripts, explicit sharing and administrator audit. It retains the existing private default for new team sessions. Team mode remains loopback-only. Do not enable model turns, command execution, terminals, tools or direct Managed API access for members.

## Decisions

New team workspace sessions are private at insert time. Do not migrate existing session visibility. Apply both the current workspace grant and session ownership; even an administrator is not exempt. Only the creator with operator access may publish a supported session to workspace readers or withdraw sharing. Sharing includes future messages. Withdrawal stops subsequent reads, not copies already made.

The Web Shell workspace panel uses same-origin POST `/team/workspaces/sessions/{query,read,share}`. The Node gateway signs narrow validated requests as the actual caller. Java internal handlers check the active tenant, selected workspace and grants before returning a page or updating visibility. Never substitute a default workspace. Reuse session ACL fields and transcript reads; no public API version or schema change.

On a 403 or 404 from session creation, listing, reading or sharing, discard stale workspace controls and reload the current account’s grants from the first page. A failed reload must not restore old permissions.

Only administrators can read the last 200 tracked operations via `GET /team/audit`. The in-memory history excludes session browsing. Never record credentials, messages or raw request bodies. This is not a durable compliance log.

## Acceptance

Use independent accounts with access to the same workspace. Check private creation, explicit sharing and withdrawal, pagination, revocation, persistence after restart, audit access, and denial of execution. Check the personal-mode path and both desktop and narrow layouts.
