# Copying Local Managed session links

[English](managed-sidebar-session-links.md) | [简体中文](managed-sidebar-session-links.zh-CN.md)

## Problem and scope

To reference a background task, users currently have to switch sessions and copy the address bar, which can include unrelated state or credentials. Add **Copy session link** to the Local Managed sidebar menu and touch sheet, not the header. Do not change Daemon, selection, permissions, or server APIs.

## Route and interaction

The managed-only gateway owns its query route. The dual-mode entry must have the standalone shell, Managed app marker, and URL navigation controller. A provider or query parameter alone does not establish route ownership. Embedded hosts keep control of their URLs.

Build a fresh HTTP(S) chat URL from the page origin and navigation base, inferring the base for the gateway with the existing standalone path rules. Only set `managed=1` and `managedSession` from the chosen row. Neither user info, the previous session path, workspace, query nor fragment is inherited. The link identifies a session, not an access grant; reopening requires normal authentication.

Use the shared clipboard writer on selection, including its legacy fallback. Report success or failure through the shell's localized toast without activating the row.

## Acceptance

For both launch modes and LOCAL and EXTERNAL tasks, verify that current and background links reopen the chosen task in Chromium without changing the source selection or history. Check desktop keyboard and pointer, narrow touch, host gating, encoded IDs, deployment prefixes, credential exclusion and unavailable clipboard feedback.
