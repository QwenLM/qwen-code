# 嵌入式 Web Shell 经典浅色配色

[English](web-shell-classic-light.md) | [简体中文](web-shell-classic-light.zh-CN.md)

## 范围与决策

浅灰画布与白色宿主不协调。`WebShell` 和 `ManagedAgentWebShell`（含 `renderManagedAgentWebShell`）接受 `lightThemeVariant?: 'default' | 'classic'`。仅经典浅色覆盖 #20883 和 #20911 改动的变量。变体由宿主实例指定，不属于持久化主题。不新增设置或回调，不改变独立版默认值和深色配色。

## 实现与验收

主界面与 Shadow 面板共享 `App.module.css` 配色。避免弹窗局部变量遮蔽 Portal 配色，变体变化时刷新托管导航槽。验证纯白画布、原文字颜色、次级底色工具卡及无阴影输入框。切到深色再切回应恢复经典浅色；改回默认值应恢复浅灰，且不影响相邻实例。
