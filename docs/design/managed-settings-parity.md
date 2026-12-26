# Managed Web Shell settings

[English](managed-settings-parity.md) | [简体中文](managed-settings-parity.zh-CN.md)

## Scope

Managed standalone lacks the Daemon Settings page. Share navigation, search and supported browser controls without importing Daemon services. The Java deployment configuration is not a user preference store. Do not expose permissions, credentials or unsupported controls.

## Design

Use authenticated Managed Web Shell operations for new-session model and optional effort as one selection. Store by tenant and actor, optionally qualified by a validated workspace. Reset removes that layer. Offer only server-approved options. The creation form resolves explicit choice before workspace, user and existing defaults; never carry effort across models. Distinguish agent-default selections from catalog models even when an id matches the agent id, while using raw model IDs for search, vendor icons and host callbacks. A successful save or reset immediately confirms the returned preferences for that scope, including when Settings hides the form. Unsaved Managed default edits surface a dirty indicator and require confirmation when leaving or closing Settings. A transient preference refresh failure reuses the latest confirmed catalog and personal default, keeps each workspace's confirmed override layer, preserves a resolvable explicit choice, offers retry, and blocks unresolved explicit choices or unconfirmed workspace fallback submissions. Freeze the selection on retry. An additive `V14__compat_model_preferences.sql` migration stores preferences by tenant and actor without changing existing rows; older servers keep their creation behavior. Existing sessions and Daemon writes stay unchanged.

## Acceptance

Verify two browser contexts, two actors and two workspaces, reset, unavailable options, older servers, failed saves, mobile navigation and the actual create request. Browser preferences remain local. No shared workspace mutation.
