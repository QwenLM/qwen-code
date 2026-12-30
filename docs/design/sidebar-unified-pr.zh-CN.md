# 侧栏每行只显示一个 PR 预览

[English](sidebar-unified-pr.md) | [简体中文](sidebar-unified-pr.zh-CN.md)

## 问题与范围

从会话标题移到 PR 徽章时，可操作的详情会被另一份摘要替换。改由会话行统一管理悬停。保留独立徽章、触屏面板、点击去向和后端契约。

## 设计与验收

- `SessionDetailsTooltip` 统一管理锚点及其中 `SessionPrBadge` 的预览。行内移动保留同一弹层节点、滚动和展开状态。Escape 关闭，点击仍可导航。
- 复用现有 PR 分组、Watch 状态及操作。活跃 PR 排在工作区信息之前。历史记录折叠并显示数量，全部终态时保留最新一条可见。技术标识留在底部。
- 使用 Vitest 和 Playwright 验证直接进入徽章、键盘聚焦、跨行关闭、刷新、只读操作和移动端激活。无待定事项。
