# Web Shell settings coverage

[English](web-shell-brand-settings.md) | [简体中文](web-shell-brand-settings.zh-CN.md)

## Scope and decisions

Brand settings currently require file edits. Expose `ui.brand.name` and `ui.brand.logoPath` at user scope only. Keep system precedence, refuse environment expansion and limit browser-selected files to validated SVGs directly under `brand/` beside user settings. Keep existing manual paths working. Refresh from `/brand` after changes rather than trusting submitted text or replacing host overrides.

The panel also hides four supplied settings. Reuse its scope and reset controls for `ui.hideTips`, `worktree.defaultForNewSessions`, `model.reasoningEffort` and `ui.allowedApprovalModes`. These configure preferences, not new permission grants or changes to existing session overrides. Leave MCP and Live Voice in their dedicated controls.

## Acceptance

Verify all six entries, persistence, reset and brand refresh without navigation. Reject workspace branding and unsafe paths. Check localization, older daemons and out-of-order responses.
