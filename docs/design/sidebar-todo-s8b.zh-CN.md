# S8b：紧凑侧栏待办行

[English](sidebar-todo-s8b.md) | [简体中文](sidebar-todo-s8b.zh-CN.md)

## 问题与范围

三行布局（约 72 px）把审批和问答都显示为人工介入。仅调整筛选后的行动列表，不改变普通会话、目录时效、分组、计数、排序和跳转。

## 设计

`use-sidebar-action-queue.ts` 保留实时状态合并后匹配项中不同的人工原因，筛选仍使用 `manual`。`SessionActionQueue.tsx` 按队列顺序复用 `sidebar.waitingForApprovalShort` 和 `sidebar.userInputNeededShort`。`needsHuman` 或缺少明细时仍显示人工介入，包括混合场景。

首行两列网格显示标题和原因，次行工作区与 PR 横跨两列。仅视觉截断，不裁剪无障碍名称。粗指针设备允许原因换行，触屏用户无需悬停就能查看次要行动。放大字号时允许行高增长，整行支持键盘和触摸。

## 验收与风险

侧栏测试检查实时切换、回退、同时出现的原因、稳定排序和精确跳转。Chromium 检查深浅主题桌面行高 48–52 px、窄宽度及放大字号触屏布局（至少 44 px）。长译文可能截断，检查无重叠且无障碍文字完整。无待决问题。
