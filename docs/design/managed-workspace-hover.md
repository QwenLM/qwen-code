# Managed workspace hover details

[English](managed-workspace-hover.md) | [简体中文](managed-workspace-hover.zh-CN.md)

## Problem and design

ManagedWorkspaceNavigation bypasses the daemon sidebar's details card. Wrap named workspace headers in ManagedWorkspaceDetails using WorkspaceDetailsTooltip. Preserve badges, menus, keyboard focus, touch and portal behavior. Show the available directory and grouped session counts before local search; ManagedSessionsPage signals incomplete pagination with `+`.

## Scope and constraints

Load only on open. For active, unblocked workspaces use the managed Git status reader, probing discovery when present, and the workspace extension catalog independently. In workspaceOverviewModel an unknown active count means show only the catalog total. For online bound Personal Workers read only the gateway branch. Never substitute session skills, tenant channels, context usage or daemon actions. No protocol changes.

## Workspace counts and actions

Use `status.getSummary({ workspaceId })` independently of Git and extensions. The status store filters channel instances by readable workspace. Require one matching workspace and complete, matching channel rows; preserve missing data through the wire adapter. Show only the configured count, including a confirmed empty list, not connection health inferred from channel lifecycle. Session skills, package contents and context usage do not measure workspace skills or context files. Keep them hidden. No unified overview API yet: consider an authorized, optional per-workspace projection if those inventories become available or summary cost becomes a problem.

ManagedWorkspaceNavigation passes the existing Git dialog callback only for the same workspace and directory under discovery, or the existing legacy workspace target. Never infer write access. The extension manager requires a session: only the selected workspace with a matching selected session can open the managed extensions panel through ManagedSessionsPage and App. This panel does not require a daemon project. Git focus restoration suppresses one tooltip activation. Keep the workspace menu as a touch and keyboard alternative. Worker rows never use these actions.

## Acceptance

Check exact scope, denied and mixed summaries, independent response order, keyboard focus return, and mismatched session or Git targets.

Verify hover and focus, filtered and paged counts, unavailable Git, Worker isolation and cancellation on close or scope change. A failed read must not suppress other rows. Check the existing menus and narrow layouts.
