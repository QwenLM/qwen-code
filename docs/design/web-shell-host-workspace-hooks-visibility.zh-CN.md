# 宿主控制 Web Shell 工作区的 Hooks 按钮

[English](web-shell-host-workspace-hooks-visibility.md) | [简体中文](web-shell-host-workspace-hooks-visibility.zh-CN.md)

嵌入 Web Shell 的宿主可以提供完整列表来选择工作区概览项。宿主如果只需要隐藏 Hooks 按钮，就要复制默认列表以保留其他项。

增加可选的 `sidebar.workspaceOverview.showHooks` 配置。设置为 `false` 时，侧边栏会在渲染和请求概览项数据之前移除 Hooks。省略该配置或设置为 `true` 时，沿用原先选中的概览项。这个选项也适用于自定义 `items`，并保留其顺序，宿主省略的项仍不显示。

这个选项控制工作区概览入口。会话诊断、项目审批、Hook 执行和守护进程权限沿用原有规则。

验证默认的工作区概览显示 Hooks，设置为 `false` 后隐藏按钮且跳过对应的概览请求，将宿主选项改回后恢复按钮。确认 Hooks 隐藏时仍可以访问其他概览项。
