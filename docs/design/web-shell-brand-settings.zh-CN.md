# Web Shell 设置覆盖范围

[English](web-shell-brand-settings.md) | [简体中文](web-shell-brand-settings.zh-CN.md)

## 范围与决策

品牌设置目前需要手改文件。仅在用户范围开放 `ui.brand.name` 和 `ui.brand.logoPath`。保留系统优先级，拒绝环境变量展开，浏览器只能选择用户配置文件旁 `brand/` 直属的已校验 SVG。既有手写路径继续有效。修改后重新获取 `/brand`，不直接信任提交文本或覆盖宿主品牌。

设置页还隐藏了四个已下发的选项。为 `ui.hideTips`、`worktree.defaultForNewSessions`、`model.reasoningEffort` 和 `ui.allowedApprovalModes` 复用现有作用域与重置控件。它们只设置偏好，不授予新权限或改变已有会话覆盖。MCP 和 Live Voice 保留专属控件。

## 验收

检查六项入口、持久化、重置及无跳转品牌刷新。拒绝工作区品牌配置及不安全路径。检查本地化、旧 daemon 和响应乱序。
