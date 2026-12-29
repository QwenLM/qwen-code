# Web Shell hook timeout warning visibility

[English](web-shell-hook-timeout-warning-visibility.md) | [简体中文](web-shell-hook-timeout-warning-visibility.zh-CN.md)

The Hooks dialog flags command hooks that still use legacy millisecond timeouts. Operators who intentionally keep that format need a way to hide the label while continuing to manage those hooks.

Add a **Show legacy timeout warnings** switch to the dialog when the workspace has this warning. It starts on. Store the preference in the current browser and origin so it survives reopening the dialog and reloading the page. If storage is unavailable, the switch still works while the dialog is open.

The switch remains usable in read-only workspaces. It affects only the legacy timeout badge in this dialog. Hook rows, other health badges, daemon settings, and timeout interpretation retain their existing behavior.

Verify that switching off removes the badge while keeping the hook and other diagnostics visible, reloading retains the choice, and switching on restores the badge. Check desktop, narrow layouts, and keyboard operation.
