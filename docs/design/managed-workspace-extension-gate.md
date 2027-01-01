# Managed workspace extension actions

[English](managed-workspace-extension-gate.md) | [简体中文](managed-workspace-extension-gate.zh-CN.md)

## Problem and decision

The Workspace menu treated the presence of a provider method as support. The menu and the details card now both require `extensions.list` to confirm `supported === true` and return an array. A count of zero still permits management. Keep the existing active, matching session and workspace checks; a read-only hover count does not grant access.

## Lifetime and trade-off

Each open surface reads independently. The menu queries only its eligible workspace, never the whole list. Opening the menu after a hover reads again instead of caching stale permissions. Key results by provider, client, workspace and selected session, so a session switch re-reads the workspace catalog rather than reusing another session's confirmation. Cancel on close or scope change and ignore late completions. The opened manager takes focus on its heading, and returning focus from a dismissed menu stays programmatic so the details card does not reopen. Removal blocking is separate: an active workspace with open sessions keeps extension management reachable, while removal stays disabled. No changes to other capabilities or the manager's own checks.

## Acceptance

Open the menu directly with keyboard and touch. Pending, failed, malformed and unsupported responses leave no action or stray separator. A supported empty catalog opens the manager. Switch sessions and workspaces during a pending read and verify isolation, then reopen to retry. The count reads once, not as a repeated label. A workspace that cannot be removed still opens the manager, and removal stays disabled with its reason.
