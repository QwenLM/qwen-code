# 宿主控制钩子统计弹窗底部的管理按钮

[English](web-shell-hook-statistics-manage-button.md) | [简体中文](web-shell-hook-statistics-manage-button.zh-CN.md)

每轮对话的「钩子统计」弹窗在可以管理 Hook 时会显示「管理 Hooks」按钮。嵌入宿主可能提供自己的管理入口，希望用这个弹窗查看执行结果。

在 `WebShell` 和 `WebShellWithProviders` 上提供 `showHookStatisticsManageButton`。设置为 `false` 时隐藏底部按钮。省略该选项或传入 `true` 时沿用现有可用条件。

该设置通过 Web Shell 的实例级定制控制底部按钮。弹窗继续显示统计摘要和执行条目，符合条件的失败条目也提供「禁用此 Hook」操作。

在嵌入式工作区会话中验证两种状态。使用键盘打开钩子统计，检查底部按钮和执行条目，并展开一条失败的记录访问对应操作。
