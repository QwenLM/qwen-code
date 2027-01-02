# Host control of the Hook statistics footer

[English](web-shell-hook-statistics-manage-button.md) | [简体中文](web-shell-hook-statistics-manage-button.zh-CN.md)

The per-turn Hook statistics dialog shows a **Manage hooks** button when management is available. An embedded host may offer its own route to that management panel and want to use the dialog to present execution results.

Expose `showHookStatisticsManageButton` on `WebShell` and `WebShellWithProviders`. Setting it to `false` omits the footer button. Omitted and `true` use the existing availability rules.

The setting controls the footer button through Web Shell's per-instance customization. The dialog still displays its summary and execution rows, including the guided disable action on applicable failed executions.

Verify both states in an embedded workspace session. Open Hook statistics using the keyboard, check the footer button and execution rows, and expand a failed row to reach its guided action.
