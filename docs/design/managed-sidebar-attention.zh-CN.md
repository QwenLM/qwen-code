# Managed 侧栏待办提示（D1）

[English](managed-sidebar-attention.md) | [简体中文](managed-sidebar-attention.zh-CN.md)

## 问题与范围

运行圆点无法说明其他根会话需要审批还是回答。仅在 Managed 导航消费 [D0 列表快照](managed-session-attention.zh-CN.md)。不改后端、生成契约、Legacy、总览、运行时或请求。

## 设计

`java-managed-agent-provider.ts` 将独立的可选布尔值 `pendingApproval` 和 `pendingQuestion` 传入 `ManagedAgentSessionSummary`。仅 `true` 显示文字。`false` 清除对应原因；缺失表示未知，既不继承之前的提示，也不宣称无待办。快照不授予权限，列表刷新前可能滞后。

即使 `updatedAt` 未增加，`ManagedSessionsPage.tsx` 和 `managed-sidebar-bridge.ts` 也使用新列表中的标记。选中会话和后台详情刷新没有该投影，仅在会话和工作区均相同时保留列表标记。重复应用相同详情必须保持列表引用稳定，避免渲染循环。

`ManagedSessionNavigationRow` 直接从当前未选中行派生本地化文案，不按会话 ID 缓存。保留宿主按身份切换 `productScope` 重新挂载及工作区列表边界。保留运行指示、标题、阶段和操作。两种原因均进入按钮的自然可访问名，无需悬停。选中会话沿用实时操作控件。宿主导航未激活时，所有行（包括之前选中的会话）都显示列表待办提示；重新激活后仅选中行隐藏提示。

## 验收

测试两种原因并存、单独出现、清除与缺失、选中和跨范围复用，以及选中 ID 不变时切换导航激活/未激活。隔离浏览器对比桌面和窄屏明暗主题截图，检查可访问名及没有额外逐会话读取。运行构建、类型检查和 managed-host 无 daemon 门禁。无待决问题。
