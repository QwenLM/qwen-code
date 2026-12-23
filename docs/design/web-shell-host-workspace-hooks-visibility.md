# Host control of the Web Shell workspace Hooks button

[English](web-shell-host-workspace-hooks-visibility.md) | [简体中文](web-shell-host-workspace-hooks-visibility.zh-CN.md)

Embedded hosts can choose workspace overview items by providing a complete list. A host that only needs to hide the Hooks button has to duplicate the default list to keep the other items.

Add the optional `sidebar.workspaceOverview.showHooks` option. `false` removes Hooks from the effective overview items before the sidebar renders or requests them. Omitted and `true` preserve the existing item selection. The option also applies to custom `items`, preserving their order and keeping items omitted by the host out of the overview.

The option controls the workspace overview entry. Session diagnostics, project approval, Hook execution, and daemon permissions continue to follow their existing rules.

Verify the default overview exposes Hooks, `false` hides the button and skips the corresponding overview request, and switching the host option back restores the button. Confirm another item is reachable when Hooks is hidden.
